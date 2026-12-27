// DSH 0.4 Files search. Discovery runs on the SSH host. The query is never
// part of the shell command and ignored/hidden names are filtered by rg.
import { StringDecoder } from 'node:string_decoder';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { GLOB_VCS_EXCLUDES, RAW_OUTPUT_MAX_BYTES } from '../tools/search-core.js';
import { sortedDirectory } from '../ssh/file-queries.js';
import { shellQuoteSingle } from '../ssh/pool.js';

const failed = message => new RemoteError('workspace-file/search-failed', message, {});

function listingCommand(request, sorted) {
  const args = ['rg', '--no-config', '--files', '--null', '--path-separator=/'];
  if (sorted) args.push('--sort=path');
  if (request.includeHidden) args.push('--hidden');
  if (!request.respectGitignore) args.push('--no-ignore');
  for (const name of [...GLOB_VCS_EXCLUDES, ...(request.excludedPaths ?? [])]) {
    if (typeof name !== 'string' || name.includes('\0')) {
      throw new RemoteError('gateway/bad-request', 'Invalid search exclusion', {});
    }
    const literal = name.replace(/[\\*?[\]{}!]/g, '\\$&');
    args.push(shellQuoteSingle('--glob=!' + (name.includes('/') ? '/' : '') + literal));
  }
  return 'exec ' + args.join(' ');
}

async function* output(conn, cmd, options) {
  if (conn.execStream) return yield* conn.execStream(cmd, options);
  const result = await conn.exec(cmd, options);
  yield { stream: 'stdout', chunk: Buffer.from(result.stdout) };
  yield { exitCode: result.signal ? -1 : result.code };
}

export async function searchRemoteFiles(conn, remotePath, request, config = {}, signal) {
  const { maxEntries = 100_000, maxResults = 512, timeoutMs = 30_000 } = config;
  const needle = request.query.trim().toLowerCase();
  if (!needle) throw new RemoteError('gateway/bad-request', 'query must not be blank', {});
  const byPath = needle.includes('/');
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(failed('Workspace file search timed out')), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;

  // An unsorted listing can run in parallel. If it exceeds the file budget,
  // switch to a deterministic path-ordered prefix under the same deadline.
  async function scan(sorted) {
    const matches = new Map();
    const decoder = new StringDecoder('utf8');
    const options = { cwd: remotePath, maxStdoutBytes: RAW_OUTPUT_MAX_BYTES, signal: combined };
    let pending = '', count = 0, work = 0;
    for await (const item of output(conn, listingCommand(request, sorted), options)) {
      combined.throwIfAborted();
      if ('exitCode' in item) {
        if (item.exitCode === 127) throw failed('Workspace file search requires ripgrep (rg) on the SSH host');
        if (![0, 1, 2].includes(item.exitCode)) throw failed('Remote file search exited with code ' + item.exitCode);
        return { matches, incomplete: item.exitCode === 2 || pending.length > 0 };
      }
      if (item.stream !== 'stdout') continue;
      const paths = (pending + decoder.write(item.chunk)).split('\0');
      pending = paths.pop();
      for (let file of paths) {
        if (!file || /(^|\/)(?:\.{0,2})(?:\/|$)/.test(file)) continue;
        if (++count > maxEntries) return { matches, stopped: true, incomplete: true };
        // Only files and their ancestors are discoverable. Empty directories
        // and symlinks are deliberately absent from the rg listing.
        for (let type = 'file'; file; type = 'directory') {
          const pos = file.lastIndexOf('/');
          const text = byPath ? file : file.slice(pos + 1);
          if (text.toLowerCase().includes(needle)) matches.set(file, type);
          if (pos < 0) break;
          file = file.slice(0, pos);
        }
      }
      work += item.chunk.length;
      if (work >= 256 * 1024) { await yieldToIO(); work = 0; }
    }
    throw failed('Remote file search ended without an exit status');
  }

  try {
    combined.throwIfAborted();
    const info = await (await conn.fs()).stat(remotePath);
    combined.throwIfAborted();
    if (!info) throw new RemoteError('workspace-file/not-found', 'Search directory does not exist', {});
    if (info.type !== 'directory') throw new RemoteError('workspace-file/not-directory', 'Search target is not a directory', {});
    let listing = await scan(false);
    if (listing.stopped) listing = await scan(true);
    const entries = Array.from(listing.matches, ([path, type]) => ({ path, type, depth: path.split('/').length }));
    const page = await sortedDirectory(entries, (a, b) => a.depth - b.depth || (a.path < b.path ? -1 : 1), maxResults);
    combined.throwIfAborted();
    return {
      matches: page.map(({ path, type }) => ({ path, type })),
      truncated: entries.length > page.length,
      incomplete: listing.incomplete,
    };
  } catch (error) {
    combined.throwIfAborted();
    if (error instanceof RemoteError) throw error;
    throw failed('Could not search the SSH workspace: ' + error.message);
  } finally { clearTimeout(timer); }
}
