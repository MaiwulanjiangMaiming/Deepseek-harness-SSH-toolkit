// dsh-ssh-toolkit — make the built-in UI work inside a remote workspace.
//
// The agent tools are routed per session, but two UI surfaces still talk to the
// local machine: the Files sidebar (workspaceFiles service → ctx.fs) and the
// Terminal panel (subprocess.spawnTerminal). This module bridges both at their
// public seams, without forking DSH:
//
//   workspaceFiles.list/read/readBytes/stat/changes/relativePath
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
import path from 'node:path';
import { posix } from 'node:path';
import { mapLocalToRemote } from '../workspace/router.js';

/** Map a workspace root + target path to the remote host/path, or null when local. */
export function remoteTarget(workspaceRoot, targetPath) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return null;
  const root = mapLocalToRemote(workspaceRoot);
  if (root === null) return null;
  const target = typeof targetPath === 'string' && targetPath.length > 0
    ? (path.isAbsolute(targetPath) ? path.normalize(targetPath) : path.resolve(workspaceRoot, targetPath))
    : workspaceRoot;
  const rel = path.relative(workspaceRoot, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const relPosix = rel.split(path.sep).join('/');
  const remotePath = rel === '' ? root.remotePath : posix.join(root.remotePath, relPosix);
  return { hostId: root.hostId, remotePath, relativePath: relPosix, localPath: target };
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
  const start = Math.max(1, offset);
  const lines = String(text).split('\n');
  const slice = lines.slice(start - 1, start - 1 + Math.max(1, limit));
  const body = slice.join('\n');
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    throw new Error(`lines ${start}-${start + slice.length - 1} exceed the ${maxBytes} byte cap`);
  }
  return {
    text: body,
    lines: slice.length,
    eof: start - 1 + slice.length >= lines.length,
  };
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
// second DSH instance (or an external writer) racing after listDir().
const uploadQueues = new Map();
export async function writeRemoteUpload(pool, hostId, dir, name, data) {
  const key = JSON.stringify([hostId, dir, name]);
  const previous = uploadQueues.get(key) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => withConn(pool, hostId, async conn => {
    const fs = await conn.fs();
    const taken = new Set((await fs.listDir(dir)).map(entry => entry.name));
    for (let attempt = 0; attempt < 32; attempt++) {
      const finalName = uniqueUploadName(name, taken);
      const target = posix.join(dir, finalName);
      try {
        await fs.writeFileAtomic(target, data, { exclusive: true });
        return target;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        taken.add(finalName);
      }
    }
    throw new Error('Could not reserve a unique remote filename');
  }));
  uploadQueues.set(key, task);
  try { return await task; }
  finally { if (uploadQueues.get(key) === task) uploadQueues.delete(key); }
}

/** Read one line window remotely without downloading the whole file (awk + stderr total). */
export async function remoteTextWindow(conn, remotePath, offset, limit, maxBytes, { includeTotal = false, signal } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('workspace-file/invalid-range');
  }
  const last = offset + limit - 1;
  const cmd = "LC_ALL=C awk -v s=" + offset + " -v e=" + last
    + " 'NR>=s && NR<=e {print} END {print NR > \"/dev/stderr\"}' " + shellQuote(remotePath);
  let out;
  try {
    out = await conn.exec(cmd, { signal, timeoutMs: 20000, maxStdoutBytes: Math.max(maxBytes + 65536, 131072) });
  } catch {
    signal?.throwIfAborted();
    return null; // awk missing / output overflow: caller falls back to a bounded full read
  }
  if (out.code !== 0) return null;
  const total = Number.parseInt(String(out.stderr || '').trim(), 10);
  if (!Number.isInteger(total) || total < 0) return null;
  let text = String(out.stdout || '');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('workspace-file/too-large: page exceeds the ' + maxBytes + ' byte cap');
  if (text.includes('\u0000')) throw new Error('workspace-file/not-text: contains NUL bytes');
  return { text, lines: offset > total ? 0 : text.split('\n').length, eof: last >= total,
    ...(includeTotal ? { total } : {}) };
}

/**
 * Install the UI bridge on a host context.
 * @param ctx - plugin context carrying workspaceFiles / subprocess / sshPool.
 */
export function installUiBridge(ctx) {
  ctx.inject(['workspaceFiles', 'sshPool'], (scope) => {
    installWorkspaceFiles(scope.workspaceFiles, scope.sshPool, scope);
  });
  ctx.inject(['subprocess', 'sshPool'], (scope) => {
    installTerminal(scope.subprocess, scope.sshPool);
  });
  ctx.inject(['fileUploads', 'agents', 'sshPool'], (scope) => {
    installUploads(scope.fileUploads, scope.agents, scope.sshPool);
  });
  ctx.inject(['terminalController', 'sshPool'], (scope) => {
    installTerminalLabels(scope.terminalController, scope.sshPool);
  });
}

/** Acquire one pooled connection and always hand the slot back. */
async function withConn(pool, hostId, fn) {
  const cfg = pool.getHost(hostId);
  if (!cfg) throw new Error('SSH host "' + hostId + '" is not configured');
  const conn = await pool.acquire({ ...cfg, id: hostId });
  try {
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
    relativePath: service.relativePath.bind(service),
  };

  const remoteOf = (fileScope, p) => remoteTarget(fileScope?.workspaceRoot, p);

  service.list = async (fileScope, p, signal) => {
    const target = remoteOf(fileScope, p);
    if (target === null) return original.list(fileScope, p, signal);
    signal?.throwIfAborted?.();
    const entries = await withConn(pool, target.hostId, async (conn) => {
      const fs = await conn.fs();
      return fs.listDir(target.remotePath);
    });
    // Match the local backend's ordering so the tree is stable across backends.
    const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name));
    const capped = sorted.slice(0, config.maxEntries);
    return {
      path: target.relativePath,
      entries: capped.map((entry) => ({
        name: entry.name,
        type: entryType(entry.type),
        ...entry.size === undefined ? {} : { size: entry.size },
      })),
      truncated: sorted.length > capped.length,
    };
  };

  service.stat = async (fileScope, p, signal) => {
    const target = remoteOf(fileScope, p);
    if (target === null) return original.stat(fileScope, p, signal);
    signal?.throwIfAborted?.();
    const info = await withConn(pool, target.hostId, async (conn) => (await conn.fs()).stat(target.remotePath));
    if (info === undefined) throw new Error('workspace-file/not-found: "' + p + '"');
    return { absolutePath: target.localPath, version: versionOf(info), ...info.size === undefined ? {} : { bytes: info.size } };
  };

  service.read = async (fileScope, p, range, signal) => {
    const target = remoteOf(fileScope, p);
    if (target === null) return original.read(fileScope, p, range, signal);
    signal?.throwIfAborted?.();
    const offset = range?.offset ?? 1;
    const limit = range?.limit ?? config.maxLines;
    const page = await withConn(pool, target.hostId, async (conn) => {
      const fs = await conn.fs();
      const info = await fs.stat(target.remotePath);
      if (info === undefined) throw new Error('workspace-file/not-found: "' + p + '"');
      if (info.type !== 'file') throw new Error('workspace-file/not-file: "' + p + '"');
      // A remote awk window avoids downloading a multi-hundred-MB log just to
      // show its first page; fall back to a bounded full read when awk fails.
      const window = await remoteTextWindow(conn, target.remotePath, offset, limit, config.maxBytes, { signal });
      if (window !== null) return { info, ...window };
      if (info.size !== undefined && info.size > config.maxFileBytes) throw new Error('workspace-file/too-large: "' + p + '"');
      const text = await fs.readText(target.remotePath);
      if (text.includes('\u0000')) throw new Error('workspace-file/not-text: "' + p + '" contains NUL bytes');
      return { info, ...pageOf(text, offset, limit, config.maxBytes) };
    });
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
    const target = remoteOf(fileScope, p);
    if (target === null) return original.readBytes(fileScope, p, options, signal);
    signal?.throwIfAborted?.();
    const resolved = options?.baseFile === undefined
      ? target
      : remoteTarget(fileScope?.workspaceRoot, path.resolve(path.dirname(options.baseFile), p));
    if (resolved === null) throw new Error('workspace-file/outside-workspace: "' + p + '"');
    const offset = options?.range?.offset ?? 0;
    const length = options?.range?.length;
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) {
      throw new Error('workspace-file/invalid-range');
    }
    const { info, data } = await withConn(pool, resolved.hostId, async (conn) => {
      const fs = await conn.fs();
      const st = await fs.stat(resolved.remotePath);
      if (st === undefined) throw new Error('workspace-file/not-found: "' + p + '"');
      const requested = length ?? (st.size === undefined ? undefined : Math.max(0, st.size - offset));
      if (requested > config.maxFileBytes) throw new Error('workspace-file/too-large: "' + p + '"');
      const data = await fs.readBytes(resolved.remotePath, { offset, length: requested ?? config.maxFileBytes + 1 });
      if (data.length > config.maxFileBytes) throw new Error('workspace-file/too-large: "' + p + '"');
      return { info: st, data };
    });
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
    const target = remoteOf(fileScope, p);
    if (target === null) return yield* original.changes(fileScope, p, signal);
    signal?.throwIfAborted?.();
    yield { kind: 'ready' };
    let last = await withConn(pool, target.hostId, async (conn) => (await conn.fs()).stat(target.remotePath)).catch(() => undefined);
    while (!signal?.aborted) {
      await new Promise((resolve) => {
        // Remove the abort listener when the timer wins, or a long-open Files panel
        // accumulates one listener per 3s tick on the same signal.
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve();
        }, 3000);
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      if (signal?.aborted) return;
      const next = await withConn(pool, target.hostId, async (conn) => (await conn.fs()).stat(target.remotePath)).catch(() => undefined);
      if (versionOf(next) !== versionOf(last)) {
        last = next;
        yield { kind: 'change', absolutePath: target.localPath, version: versionOf(next) };
      }
    }
  };

  service.relativePath = async (fileScope, baseFile, p, signal) => {
    const base = remoteOf(fileScope, baseFile);
    if (base === null) return original.relativePath(fileScope, baseFile, p, signal);
    signal?.throwIfAborted?.();
    return path.resolve(path.dirname(base.localPath), p);
  };

  Object.defineProperty(service, '__dshSshToolkitBridge', { value: true, enumerable: false });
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
  Object.defineProperty(subprocess, '__dshSshToolkitBridge', { value: true, enumerable: false });
  return subprocess;
}


function installUploads(service, agents, pool) {
  if (!service || typeof service.uploadStream !== 'function' || service.__dshSshToolkitUpload) return service;
  const original = service.uploadStream.bind(service);
  service.uploadStream = async (request) => {
    const agent = agents.get(request.sessionId);
    const target = remoteTarget(agent?.session?.header?.cwd, agent?.session?.header?.cwd);
    if (target === null) return original(request);
    const chunks = [];
    let total = 0;
    for await (const chunk of request.data) {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > 256 * 1024 * 1024) throw new Error('upload exceeds the 256 MiB remote-write limit');
      chunks.push(bytes);
    }
    const data = Buffer.concat(chunks);
    const remotePath = await writeRemoteUpload(pool, target.hostId, target.remotePath, request.name, data);
    // Keep the normal attachment receipt (the message card and the model request
    // still work) while the bytes also land in the remote workspace.
    return original({ ...request, name: posix.basename(remotePath), data: (async function* () { yield data; })() });
  };
  Object.defineProperty(service, '__dshSshToolkitUpload', { value: true, enumerable: false });
  return service;
}

export function installTerminalLabels(controller, pool) {
  if (!controller || controller.__dshSshToolkitLabels) return controller;
  const originalSpawn = controller.spawn.bind(controller);
  // DSH 0.2.1 called spawn(agent, owner, request, signal); 0.2.2 added an id and
  // a prepare callback before the signal. Forward the arguments unchanged so the
  // wrapper does not depend on the running DSH signature.
  controller.spawn = async (...args) => {
    const terminal = await originalSpawn(...args);
    const agent = args[0];
    const target = remoteTarget(agent?.session?.header?.cwd, agent?.session?.header?.cwd);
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
      const target = remoteTarget(agent?.session?.header?.cwd, agent?.session?.header?.cwd);
      return target === null ? environment : { ...environment, cwd: target.remotePath };
    };
  }
  Object.defineProperty(controller, '__dshSshToolkitLabels', { value: true, enumerable: false });
  return controller;
}
