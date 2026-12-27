// dsh-ssh-toolkit — make the built-in UI work inside a remote workspace.
//
// The agent tools are routed per session, but two UI surfaces still talk to the
// local machine: the Files sidebar (workspaceFiles service → ctx.fs) and the
// Terminal panel (subprocess.spawnTerminal). This module bridges both at their
// public seams, without forking DSH:
//
//   workspaceFiles.list/search/read/readBytes/stat/changes/relativePath
//     → placeholder-scoped paths are served over SFTP; local paths delegate to
//       the original implementation unchanged.
//   subprocess.spawnTerminal
//     → when the requested cwd is a placeholder, the local PTY runs
//       `ssh -tt <host> 'cd <remote> && exec bash -l'` instead of a local shell,
//       so resize/scrollback/input all keep working through the official
//       terminal implementation.
//
// Everything is additive: without a remote workspace both services behave
// exactly as before.
import os from 'node:os';
import { mkdtemp, open, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { posix } from 'node:path';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { mapLocalToRemote } from '../workspace/router.js';
import { currentWorkspace } from '../workspace/current.js';
import { waitForShared } from '../async.js';
import { fileWatchers } from './file-watch.js';
import { searchRemoteFiles } from './file-search.js';
import { sharedFileQueries, sortedDirectory } from '../ssh/file-queries.js';

/** Map a workspace root + target path to the remote host/path, or null when local. */
export function remoteTarget(workspaceRoot, targetPath) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return null;
  const root = mapLocalToRemote(workspaceRoot);
  if (root === null) return null;
  const target = typeof targetPath === 'string' && targetPath.length > 0
    ? (path.isAbsolute(targetPath) ? path.normalize(targetPath) : path.resolve(workspaceRoot, targetPath))
    : workspaceRoot;
  const rel = path.relative(workspaceRoot, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  const relPosix = rel.split(path.sep).join('/');
  const remotePath = rel === '' ? root.remotePath : posix.join(root.remotePath, relPosix);
  return { hostId: root.hostId, remotePath, relativePath: relPosix, localPath: target };
}

// Older hosts pass a workspaceRoot and string. In 0.4 each authorized root
// has its own host. Only a local root created by this plugin is ours. In
// particular, a native execution host may have an identical absolute path.
function fileTarget(scope, location, baseFile) {
  if (location?.hostId !== undefined) return null;
  const requested = typeof location === 'string' ? location : location?.path;
  const anchor = baseFile ?? requested;
  let root = scope?.workspaceRoot;
  if (Array.isArray(scope?.roots)) {
    if (typeof location !== 'object' || !location || typeof anchor !== 'string' ||
        !path.isAbsolute(anchor) || anchor.includes('\0')) return null;
    root = undefined;
    for (const { host, rootDir } of scope.roots) {
      if (host?.kind !== 'local' || !rootDir || !path.isAbsolute(rootDir)) continue;
      const rel = path.relative(rootDir, anchor);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      if (!root || rootDir.length > root.length) root = rootDir;
    }
  }
  if (typeof anchor !== 'string' || anchor.includes('\0')) return null;
  const target = remoteTarget(root, anchor);
  if (!target || baseFile === undefined) return target;
  const relative = typeof requested === 'string' ? requested.replace(/\\/g, '/') : '';
  if (!relative || relative.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(relative) || relative.includes('\0')) {
    throw new RemoteError('gateway/bad-request', 'path must be relative when baseFile is provided', {});
  }
  const resolved = remoteTarget(root, path.resolve(path.dirname(target.localPath), relative));
  if (!resolved) throw new RemoteError('workspace-file/outside-workspace', 'File is outside the SSH workspace', {});
  return { ...resolved, base: target };
}

/** SFTP entry type → the fs vocabulary the Files sidebar renders. */
export function entryType(type) {
  if (type === 'dir') return 'directory';
  if (type === 'link') return 'symlink';
  if (type === 'file') return 'file';
  return 'other';
}

/** Stable version token for one remote file (identity is content-ish, not a hash). */
export function versionOf(info) {
  return 'sftp:' + String(info?.mtime ?? 0) + ':' + String(info?.size ?? 0);
}

/** Slice one page of lines with the same offset/limit/eof semantics as the local reader. */
export function pageOf(text, offset, limit, maxBytes) {
  const source = String(text);
  const start = Math.max(1, offset);
  let from = 0;
  for (let line = 1; line < start; line++) {
    const nl = source.indexOf('\n', from);
    if (nl < 0) return { text: '', lines: 0, eof: true };
    from = nl + 1;
  }
  let lines = 0;
  let to = from - 1;
  do {
    lines++;
    to = source.indexOf('\n', to + 1);
  } while (to >= 0 && lines < Math.max(1, limit));
  const body = source.slice(from, to < 0 ? source.length : to);
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    throw new Error(`lines ${start}-${start + lines - 1} exceed the ${maxBytes} byte cap`);
  }
  return { text: body, lines, eof: to < 0 };
}

/** Quote one argument for a POSIX shell command line. */
export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/** argv for an interactive SSH shell that lands in `remoteCwd`. */
export function sshTerminalArgv(host, remoteCwd, jumpHosts = []) {
  const args = ['-tt'];
  if (Array.isArray(jumpHosts) && jumpHosts.length > 0) {
    args.push('-J', jumpHosts.map((jump) => String(jump.user) + '@' + String(jump.host)
      + (jump.port && jump.port !== 22 ? ':' + jump.port : '')).join(','));
  } else if (host.proxyCommand) {
    // ssh expands %h/%p/%r in ProxyCommand itself.
    args.push('-o', 'ProxyCommand=' + String(host.proxyCommand));
  }
  if (host.port && host.port !== 22) args.push('-p', String(host.port));
  if (host.auth && host.auth.type === 'key' && host.auth.privateKeyPath) {
    let keyPath = String(host.auth.privateKeyPath);
    if (keyPath === '~') keyPath = os.homedir();
    else if (keyPath.startsWith('~/')) keyPath = path.join(os.homedir(), keyPath.slice(2));
    args.push('-i', keyPath);
  }
  args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3');
  args.push(String(host.user) + '@' + String(host.host));
  args.push('cd -- ' + shellQuote(remoteCwd) + ' || exit 1; if command -v bash >/dev/null; then exec bash -l; else exec sh -l; fi');
  return argv0().concat(args);
}

function argv0() {
  return ['ssh'];
}

/** Pick a free file name in a remote directory (`report.pdf` → `report (1).pdf`). */
export function uniqueUploadName(name, taken) {
  const safe = posix.basename(String(name || 'upload').replace(/\\/g, '/')).replace(/\u0000/g, '').trim() || 'upload';
  if (safe === '.' || safe === '..') throw new Error('invalid upload name');
  const ext = posix.extname(safe);
  const stem = ext === '' ? safe : safe.slice(0, -ext.length);
  let candidate = safe;
  for (let i = 1; taken.has(candidate); i += 1) candidate = stem + ' (' + i + ')' + ext;
  return candidate;
}

// Serialize competing names locally. The no-replace publish also handles a
// second DSH instance (or an external writer) racing the atomic publish.
const uploadQueues = new Map();
export async function writeRemoteUpload(pool, hostId, dir, name, data, { signal } = {}) {
  signal?.throwIfAborted();
  const key = JSON.stringify([hostId, dir, name]);
  const previous = uploadQueues.get(key);
  // Cancelling the middle waiter must release its spool immediately without
  // letting later writers bypass the active upload.
  const turn = Promise.withResolvers();
  const tail = previous ? previous.then(() => turn.promise) : turn.promise;
  uploadQueues.set(key, tail);
  tail.then(() => { if (uploadQueues.get(key) === tail) uploadQueues.delete(key); });
  try {
    if (previous) await waitForShared(previous, signal);
    return await withConn(pool, hostId, async conn => {
      const fs = await conn.fs();
      // Current adapters implement exclusive publication. Avoid listing an
      // entire directory in the common case where the chosen name is free.
      const names = async () => new Set((await fs.listDir(dir)).map(entry => entry.name));
      let taken = typeof fs.stat === 'function' ? new Set() : await names();
      for (let attempt = 0; attempt < 32; attempt++) {
        signal?.throwIfAborted();
        const finalName = uniqueUploadName(name, taken);
        const target = posix.join(dir, finalName);
        try {
          const source = typeof data === 'function' ? data() : data;
          await fs.writeFileAtomic(target, source, { exclusive: true, signal });
          return target;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (!taken.size) taken = await names();
          taken.add(finalName);
        }
      }
      throw new Error('Could not reserve a unique remote filename');
    }, signal);
  } finally {
    turn.resolve();
  }
}

/** Read one line window remotely without downloading the whole file (awk + stderr total). */
export async function remoteTextWindow(conn, remotePath, offset, limit, maxBytes, { includeTotal = false, sizeHint, signal } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('workspace-file/invalid-range');
  }
  const last = offset + limit - 1;
  if (!Number.isSafeInteger(last)) throw new Error('workspace-file/invalid-range');
  const file = shellQuote(remotePath);
  const awk = "LC_ALL=C awk -v s=" + offset + " -v e=" + last;
  // A sidebar page needs just one lookahead line. For tools requiring an
  // exact total on large files, let wc count newlines and bytes in native
  // code and check whether the final record has a newline.
  const fastTotal = includeTotal && sizeHint >= 1024 * 1024;
  let cmd;
  if (fastTotal) {
    const reader = offset > 65536
      ? "LC_ALL=C sed -n '" + offset + "," + last + "p;" + last + "q'"
      : awk + " 'NR>=s {print} NR==e {exit}'";
    cmd = 'f=' + file + '; ' + reader + ' < "$f" && LC_ALL=C wc -lc < "$f" >&2'
      + ' && LC_ALL=C tail -c 1 < "$f" | LC_ALL=C wc -l >&2';
  } else {
    const stop = includeTotal ? '' : 'NR>e {exit} ';
    cmd = awk + " '" + stop + "NR>=s && NR<=e {print} END {print NR > \"/dev/stderr\"}' " + file;
  }
  let out;
  try {
    out = await conn.exec(cmd, { signal, timeoutMs: 20000, maxStdoutBytes: Math.max(maxBytes + 65536, 131072) });
  } catch (error) {
    signal?.throwIfAborted();
    if (!includeTotal && error?.stage === 'exec-output-overflow') throw new Error('workspace-file/too-large: page exceeds the ' + maxBytes + ' byte cap');
    return null; // caller may fall back to a bounded full read
  }
  const counts = String(out.stderr || '').trim();
  let total;
  if (fastTotal) {
    const result = /^(\d+)\s+(\d+)\s+([01])$/.exec(counts);
    if (out.code !== 0 || !result || Number(result[2]) !== sizeHint) {
      // The file changed size, or the host lacks a utility. Count and read
      // from one stream in that case; never mix a stale size with a page.
      return remoteTextWindow(conn, remotePath, offset, limit, maxBytes, { includeTotal, signal });
    }
    total = Number(result[1]) + (result[3] === '0' ? 1 : 0);
  } else {
    if (out.code !== 0 || !/^\d+$/.test(counts)) return null;
    total = Number(counts);
  }
  if (!Number.isSafeInteger(total) || total < 0) return null;
  let text = String(out.stdout || '');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('workspace-file/too-large: page exceeds the ' + maxBytes + ' byte cap');
  if (text.includes('\u0000')) throw new Error('workspace-file/not-text: contains NUL bytes');
  return { text, lines: Math.max(0, Math.min(last, total) - offset + 1), eof: last >= total,
    ...(includeTotal ? { total } : {}) };
}

// Cordis services can outlive a plugin fiber. Restore the exact descriptor
// (including inherited methods) unless a later wrapper took ownership.
function scopedBridge(scope, target, marker, methods, setup) {
  if (!target || target[marker]) return;
  const before = methods.map(key => Object.getOwnPropertyDescriptor(target, key));
  setup();
  if (!target[marker]) return;
  const wrappers = methods.map(key => Object.getOwnPropertyDescriptor(target, key)?.value);
  scope.effect?.(() => () => {
    for (let i = 0; i < methods.length; i++) {
      const key = methods[i];
      if (Object.getOwnPropertyDescriptor(target, key)?.value !== wrappers[i]) continue;
      if (before[i]) Object.defineProperty(target, key, before[i]);
      else delete target[key];
    }
    delete target[marker];
  }, 'dsh-ssh-toolkit: restore ' + methods[0]);
}

/**
 * Install the UI bridge on a host context.
 * @param ctx - plugin context carrying workspaceFiles / subprocess / sshPool.
 */
export function installUiBridge(ctx) {
  ctx.inject(['workspaceFiles', 'sshPool'], (scope) => {
    scopedBridge(scope, scope.workspaceFiles, '__dshSshToolkitBridge',
      ['list', 'read', 'readBytes', 'stat', 'changes', 'relativePath', 'search'],
      () => installWorkspaceFiles(scope.workspaceFiles, scope.sshPool, scope));
  });
  ctx.inject(['subprocess', 'sshPool'], (scope) => {
    scopedBridge(scope, scope.subprocess, '__dshSshToolkitBridge', ['spawnTerminal'],
      () => installTerminal(scope.subprocess, scope.sshPool));
  });
  ctx.inject(['fileUploads', 'agents', 'sshPool'], (scope) => {
    scopedBridge(scope, scope.fileUploads, '__dshSshToolkitUpload', ['uploadStream'],
      () => installUploads(scope.fileUploads, scope.agents, scope.sshPool));
  });
  ctx.inject(['terminalController', 'sshPool'], (scope) => {
    scopedBridge(scope, scope.terminalController, '__dshSshToolkitLabels', ['spawn', 'environment'],
      () => installTerminalLabels(scope.terminalController, scope.sshPool));
  });
}

/** Acquire one pooled connection and always hand the slot back. */
async function withConn(pool, hostId, fn, signal) {
  signal?.throwIfAborted();
  const cfg = pool.getHost(hostId);
  if (!cfg) throw new Error('SSH host "' + hostId + '" is not configured');
  const conn = await pool.acquire({ ...cfg, id: hostId }, { signal });
  try {
    signal?.throwIfAborted();
    return await fn(conn);
  } finally {
    pool.release(conn);
  }
}

function installWorkspaceFiles(service, pool, scope) {
  if (!service || service.__dshSshToolkitBridge) return service;
  const config = { maxLines: 5000, maxBytes: 2 * 1024 * 1024, maxFileBytes: 32 * 1024 * 1024, ...(service.config || {}) };
  const original = {
    list: service.list.bind(service),
    read: service.read.bind(service),
    readBytes: service.readBytes.bind(service),
    stat: service.stat.bind(service),
    changes: service.changes.bind(service),
    relativePath: service.relativePath?.bind(service),
    search: service.search?.bind(service),
  };

  const query = sharedFileQueries(async entries => {
    // Match the local backend's ordering and share the sort across panels.
    const page = await sortedDirectory(entries, (a, b) => a.name.localeCompare(b.name), config.maxEntries);
    return { page, truncated: entries.length > page.length };
  });
  const stat = (target, signal) => withConn(pool, target.hostId, conn => query(conn, 'stat', target.remotePath), signal);
  const watchers = fileWatchers(stat, versionOf);
  scope.effect?.(() => watchers.dispose, 'dsh-ssh-toolkit: stop file watchers');

  service.list = async (fileScope, p, signal) => {
    const target = fileTarget(fileScope, p);
    if (target === null) return original.list(fileScope, p, signal);
    signal?.throwIfAborted?.();
    const { page, truncated } = await withConn(pool, target.hostId, conn => query(conn, 'listDir', target.remotePath), signal);
    signal?.throwIfAborted?.();
    return {
      path: target.relativePath,
      entries: page.map((entry) => ({
        name: entry.name,
        type: entryType(entry.type),
        ...entry.size === undefined ? {} : { size: entry.size },
      })),
      truncated,
    };
  };

  if (original.search) service.search = async (fileScope, ...args) => {
    // 0.3 searches the workspace root. 0.4 supplies a directory location.
    const [location, request, signal] = fileScope.roots ? args : [fileScope.workspaceRoot, ...args];
    const target = fileTarget(fileScope, location);
    if (!target) return original.search(fileScope, ...args);
    return withConn(pool, target.hostId,
      conn => searchRemoteFiles(conn, target.remotePath, request, config.search, signal), signal);
  };

  service.stat = async (fileScope, p, signal) => {
    const target = fileTarget(fileScope, p);
    if (target === null) return original.stat(fileScope, p, signal);
    signal?.throwIfAborted?.();
    const info = await stat(target, signal);
    signal?.throwIfAborted?.();
    if (info === undefined) throw new RemoteError('workspace-file/not-found', 'File not found', {});
    if (info.type !== 'file') throw new RemoteError('workspace-file/not-regular-file', 'Expected a file', {});
    return { absolutePath: target.localPath, version: versionOf(info), ...info.size === undefined ? {} : { bytes: info.size } };
  };

  service.read = async (fileScope, p, range, signal) => {
    const target = fileTarget(fileScope, p);
    if (target === null) return original.read(fileScope, p, range, signal);
    signal?.throwIfAborted?.();
    const pageRange = service.resolvePage?.(range ?? {}) ?? range;
    const { offset = 1, limit = config.maxLines } = pageRange ?? {};
    if (limit > config.maxLines) throw new RemoteError('gateway/bad-request', 'Page exceeds the configured limit', {});
    const page = await withConn(pool, target.hostId, async (conn) => {
      const info = await query(conn, 'stat', target.remotePath);
      signal?.throwIfAborted?.();
      if (info === undefined) throw new RemoteError('workspace-file/not-found', 'File not found', {});
      if (info.type !== 'file') throw new RemoteError('workspace-file/not-regular-file', 'Expected a file', {});
      // A remote awk window avoids downloading a multi-hundred-MB log just to
      // show its first page; fall back to a bounded full read when awk fails.
      const window = await remoteTextWindow(conn, target.remotePath, offset, limit, config.maxBytes, { signal });
      if (window !== null) return { info, ...window };
      if (info.size !== undefined && info.size > config.maxFileBytes) throw new Error('workspace-file/too-large');
      const bytes = await (await conn.fs()).readBytes(target.remotePath, { length: config.maxFileBytes + 1, sizeHint: info.size, signal });
      if (bytes.length > config.maxFileBytes) throw new Error('workspace-file/too-large');
      const text = bytes.toString('utf8');
      if (text.includes('\u0000')) throw new Error('workspace-file/not-text: contains NUL bytes');
      return { info, ...pageOf(text, offset, limit, config.maxBytes) };
    }, signal);
    return {
      absolutePath: target.localPath,
      version: versionOf(page.info),
      ...page.info.size === undefined ? {} : { bytes: page.info.size },
      offset,
      text: page.text,
      lines: page.lines,
      eof: page.eof,
    };
  };

  service.readBytes = async (fileScope, p, options, signal) => {
    const resolved = fileTarget(fileScope, p, options?.baseFile);
    if (resolved === null) return original.readBytes(fileScope, p, options, signal);
    signal?.throwIfAborted?.();
    const range = options?.range;
    const window = range && (service.resolveWindow?.(range, p.path ?? p) ?? range);
    const offset = window?.offset ?? 0;
    const length = window?.length ?? (window ? config.maxBytes : undefined);
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        (length !== undefined && (!Number.isSafeInteger(offset + length) ||
          !Number.isSafeInteger(length) || length < 1))) {
      throw new RemoteError('gateway/bad-request', 'workspace-file/invalid-range', {});
    }
    if (length > config.maxBytes) {
      throw new RemoteError('workspace-file/too-large', 'Byte range exceeds the configured limit', { limit: config.maxBytes });
    }
    const { info, data } = await withConn(pool, resolved.hostId, async (conn) => {
      if (resolved.base) {
        const base = await query(conn, 'stat', resolved.base.remotePath);
        if (!base) throw new RemoteError('workspace-file/not-found', 'Base file not found', {});
        if (base.type !== 'file') throw new RemoteError('workspace-file/not-regular-file', 'Invalid base file', {});
      }
      const st = await query(conn, 'stat', resolved.remotePath);
      signal?.throwIfAborted?.();
      if (st === undefined) throw new RemoteError('workspace-file/not-found', 'File not found', {});
      if (st.type !== 'file') throw new RemoteError('workspace-file/not-regular-file', 'Expected a file', {});
      const requested = length ?? (st.size === undefined ? undefined : Math.max(0, st.size - offset));
      const cap = window ? config.maxBytes : config.maxFileBytes;
      if (requested > cap) throw new RemoteError('workspace-file/too-large', 'workspace-file/too-large', { limit: cap });
      const data = await (await conn.fs()).readBytes(resolved.remotePath, {
        offset, length: requested ?? cap + 1, sizeHint: st.size, signal,
      });
      if (data.length > cap) throw new RemoteError('workspace-file/too-large', 'workspace-file/too-large', { limit: cap });
      return { info: st, data };
    }, signal);
    return {
      absolutePath: resolved.localPath,
      version: versionOf(info),
      ...info.size === undefined ? {} : { bytes: info.size },
      offset,
      data,
      eof: info.size !== undefined ? offset + data.length >= info.size : length === undefined || data.length < length,
    };
  };

  // The Files tree waits for a `ready` item before it lists. Remote workspaces
  // have no local watcher, so emit ready immediately and poll the directory for
  // later changes instead of erroring out.
  service.changes = async function* (fileScope, p, signal) {
    const target = fileTarget(fileScope, p);
    if (target === null) return yield* original.changes(fileScope, p, signal);
    yield* watchers.changes(target, signal);
  };

  if (original.relativePath) service.relativePath = async (fileScope, baseFile, p, signal) => {
    const resolved = fileTarget(fileScope, p, baseFile);
    if (resolved === null) return original.relativePath(fileScope, baseFile, p, signal);
    signal?.throwIfAborted?.();
    return resolved.localPath;
  };

  Object.defineProperty(service, '__dshSshToolkitBridge', { value: true, enumerable: false, configurable: true });
  scope?.logger?.info('[dsh-ssh-toolkit] Files sidebar bridged to remote workspaces');
  return service;
}

/** ssh -J consumes hops starting from the local client, not the target. */
export function jumpChain(getHost, host) {
  const chain = [];
  const seen = new Set([host?.id]);
  let current = host;
  while (current?.proxyJump) {
    const id = current.proxyJump;
    if (seen.has(id)) throw new Error('ProxyJump cycle at "' + id + '"');
    seen.add(id);
    current = getHost(id);
    if (!current) throw new Error('ProxyJump host "' + id + '" is not configured');
    chain.push(current);
  }
  return chain.reverse();
}

function installTerminal(subprocess, pool) {
  if (!subprocess || typeof subprocess.spawnTerminal !== 'function' || subprocess.__dshSshToolkitBridge) return subprocess;
  const original = subprocess.spawnTerminal.bind(subprocess);
  subprocess.spawnTerminal = (spec) => {
    const target = remoteTarget(spec?.cwd, spec?.cwd);
    if (target === null) return original(spec);
    const host = pool.getHost(target.hostId);
    // A placeholder workspace whose host was deleted must not silently open a
    // local shell in an empty directory.
    if (!host) throw new Error('SSH host "' + target.hostId + '" is not configured; add it in Settings → SSH Connections');
    return original({
      ...spec,
      argv: sshTerminalArgv(host, target.remotePath, jumpChain((id) => pool.getHost(id), host)),
      cwd: os.tmpdir(),
      env: { ...(spec.env || {}), DSH_SSH_HOST: host.host, DSH_SSH_CWD: target.remotePath },
    });
  };
  Object.defineProperty(subprocess, '__dshSshToolkitBridge', { value: true, enumerable: false, configurable: true });
  return subprocess;
}


const UPLOAD_LIMIT = 256 * 1024 * 1024;
const MEMORY_LIMIT = 1024 * 1024;
const REPLAY_CHUNK = 256 * 1024;

// DSH consumes the attachment after the remote name is reserved. The same
// source must also survive a concurrent name collision. Keep small inputs in
// memory and spool larger ones to a private, preferably unlinked, temp file.
async function withUploadSource(request, consume) {
  const { signal } = request;
  signal?.throwIfAborted();
  let file, dir, small;
  let size = 0;
  try {
    for await (const chunk of request.data) {
      signal?.throwIfAborted();
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (size + bytes.length > UPLOAD_LIMIT) throw new Error('upload exceeds the 256 MiB remote-write limit');
      if (!bytes.length) continue;
      if (size + bytes.length <= MEMORY_LIMIT) {
        if (!small || small.length < size + bytes.length) {
          const next = Buffer.allocUnsafe(Math.min(MEMORY_LIMIT, Math.max(size + bytes.length, (small?.length || 4096) * 2)));
          small?.copy(next, 0, 0, size);
          small = next;
        }
        bytes.copy(small, size);
      } else {
        if (!file) {
          dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-upload-'));
          const tmp = path.join(dir, 'data');
          file = await open(tmp, 'wx+', 0o600);
          if (process.platform !== 'win32') await unlink(tmp);
          if (size) await file.writeFile(small.subarray(0, size), { signal });
          small = null;
        }
        await file.writeFile(bytes, { signal });
      }
      size += bytes.length;
    }
    signal?.throwIfAborted();
    if (!file) return await consume(small ? small.subarray(0, size) : Buffer.alloc(0));
    return await consume(async function* replay() {
      for (let pos = 0; pos < size;) {
        signal?.throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(REPLAY_CHUNK, size - pos));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, pos);
        if (!bytesRead) throw new Error('short read from staged attachment');
        pos += bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
    });
  } finally {
    try { await file?.close(); }
    finally { if (dir) await rm(dir, { recursive: true, force: true }); }
  }
}

function installUploads(service, agents, pool) {
  if (!service || typeof service.uploadStream !== 'function' || service.__dshSshToolkitUpload) return service;
  const original = service.uploadStream.bind(service);
  service.uploadStream = async (request) => {
    request.signal?.throwIfAborted();
    // 0.4 can restore a session lazily for its first upload.
    const agent = agents.get(request.sessionId) ?? await service.resolveAgent?.(request.sessionId);
    if (!agent || agent.session?.header?.origin === 'subagent') return original(request);
    const { host, cwd } = currentWorkspace(agent);
    const target = host == null ? remoteTarget(cwd, cwd) : null;
    if (target === null) return original(request);
    return withUploadSource(request, async source => {
      const current = currentWorkspace(agent);
      if (current.host != null || current.cwd !== cwd) throw new Error('Workspace changed during upload');
      const remotePath = await writeRemoteUpload(pool, target.hostId, target.remotePath, request.name, source, request);
      request.signal?.throwIfAborted();
      const data = typeof source === 'function' ? source() : (async function* () { yield source; })();
      return original({ ...request, name: posix.basename(remotePath), data });
    });
  };
  Object.defineProperty(service, '__dshSshToolkitUpload', { value: true, enumerable: false, configurable: true });
  return service;
}

// A session can close while the host is starting the terminal. A missing
// label must never turn a successful spawn into an apparent failure.
function terminalTarget(agent, actualCwd) {
  try {
    const { host, cwd } = currentWorkspace(agent);
    const actual = actualCwd ?? cwd;
    return host == null ? remoteTarget(actual, actual) : null;
  } catch {
    return null;
  }
}

export function installTerminalLabels(controller, pool) {
  if (!controller || controller.__dshSshToolkitLabels) return controller;
  const originalSpawn = controller.spawn.bind(controller);
  // DSH 0.2.1 called spawn(agent, owner, request, signal); 0.2.2 added an id and
  // a prepare callback before the signal. Forward the arguments unchanged so the
  // wrapper does not depend on the running DSH signature.
  controller.spawn = async (...args) => {
    const terminal = await originalSpawn(...args);
    const target = terminalTarget(args[0], terminal?.info?.cwd);
    if (target !== null && terminal && terminal.info) {
      const host = pool.getHost(target.hostId);
      if (host) terminal.info.title = host.name || host.host;
      terminal.info.cwd = target.remotePath;
    }
    return terminal;
  };
  const originalEnvironment = typeof controller.environment === 'function' ? controller.environment.bind(controller) : null;
  if (originalEnvironment !== null) {
    controller.environment = (agent, signal) => {
      const environment = originalEnvironment(agent, signal);
      const target = terminalTarget(agent, environment?.cwd);
      return target === null ? environment : { ...environment, cwd: target.remotePath };
    };
  }
  Object.defineProperty(controller, '__dshSshToolkitLabels', { value: true, enumerable: false, configurable: true });
  return controller;
}
