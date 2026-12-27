// dsh-ssh-toolkit — search tools (glob/grep)
// Provides searchErrorFor + buildSearchCaps + createGlobTool/createGrepTool for buildRoutedToolDefinitions.
// Plain JS/ESM, no build step.
import { defineTool } from '@deepseek-ai/dsh-tools';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { toolCwd } from '../src/workspace/current.js';
import { routeByCwd, resolveRemotePath } from '../src/workspace/router.js';
import { SshError } from '../src/ssh/pool.js';
import {
  GLOB_MAX_RESULTS, GREP_MAX_LINE_BYTES, GREP_MAX_MATCHES, RAW_OUTPUT_MAX_BYTES, SEARCH_META_MAX_BYTES,
  SEARCH_TIMEOUT_MS, SearchError,
  buildRemoteGlobCommand, buildRemoteGrepCommand, formatRetainedGrep, globCardPage, globSearchMeta,
  grepSearchMeta, parseGlobArgs, iterateGlobOutput, parseGrepArgs, iterateGrepOutput,
  presentGlobCall, presentGlobResult, presentGrepCall, presentGrepResult, renderGlobPaths,
  retainGrepMatches, rgGlobToRegExp, toWorkdirRelative,
} from '../src/tools/search-core.js';
function toolErrorText(err, hostId, extra) {
  const stage = err && err.stage ? ' (' + err.stage + ')' : '';
  const msg = err && err.message ? err.message : String(err);
  return '[dsh-ssh-toolkit] host ' + hostId + stage + ': ' + msg + (extra ? ' [' + extra + ']' : '');
}

export function searchErrorFor(err, hostId, toolName, cmd) {
  if (err instanceof SearchError) return err;
  if (err?.name === 'AbortError' || err?.stage === 'exec-aborted') return new SearchError(toolName + ' search cancelled', 'SEARCH_ABORTED');
  if (err instanceof SshError || (err && err.name === 'SshError')) {
    if (err.stage === 'exec-timeout') return new SearchError(toolName + ' search timed out on remote (host ' + hostId + '): ' + err.message, 'SEARCH_ABORTED');
    if (err.stage === 'exec-output-overflow') return new SearchError(toolName + ' search produced too much output (host ' + hostId + '); narrow pattern, path, or include', 'SEARCH_RAW_OUTPUT_OVERFLOW');
    return new Error(toolErrorText(err, hostId, 'command: ' + cmd));
  }
  return new Error(toolErrorText(err, hostId, 'command: ' + cmd));
}

// Process complete records as the channel delivers them. A name, a line or
// a UTF-8 code point may span packets. Yield to other sessions between bursts.
async function searchOutput(conn, cmd, caps, signal, consume) {
  const options = { timeoutMs: caps.timeoutMs, maxStdoutBytes: caps.rawOutputMaxBytes, signal };
  if (typeof conn.execStream !== 'function') {
    const result = await conn.exec(cmd, options);
    consume(result.stdout);
    return result;
  }
  const decoder = new StringDecoder('utf8');
  const stderr = [];
  const partial = [];
  let code = -1, work = 0;
  for await (const item of conn.execStream(cmd, options)) {
    signal?.throwIfAborted();
    if ('exitCode' in item) { code = item.exitCode; break; }
    if (item.stream === 'stderr') stderr.push(item.chunk);
    else {
      const text = decoder.write(item.chunk);
      const cut = text.lastIndexOf('\n') + 1;
      if (cut) {
        const lines = text.slice(0, cut);
        consume(partial.length ? partial.join('') + lines : lines);
        partial.length = 0;
      }
      if (cut < text.length) partial.push(text.slice(cut));
    }
    work += item.chunk.length;
    if (work >= 256 * 1024) {
      await yieldToIO();
      work = 0;
    }
  }
  partial.push(decoder.end());
  if (partial.length > 1 || partial[0]) consume(partial.join(''));
  return { code, stderr: Buffer.concat(stderr).toString('utf8') };
}

export function buildSearchCaps(config = {}) {
  return {
    sampleOverCapGlobResults: config.sampleOverCapGlobResults ?? false,
    maxResults: config.globMaxResults ?? GLOB_MAX_RESULTS,
    maxMatches: config.grepMaxMatches ?? GREP_MAX_MATCHES,
    maxLineBytes: config.grepMaxLineBytes ?? GREP_MAX_LINE_BYTES,
    maxMetaBytes: config.searchMetaMaxBytes ?? SEARCH_META_MAX_BYTES,
    rawOutputMaxBytes: config.searchRawOutputMaxBytes ?? RAW_OUTPUT_MAX_BYTES,
    timeoutMs: config.searchTimeoutMs ?? SEARCH_TIMEOUT_MS,
  };
}
export function createGlobTool({ ctx, searchCaps, delegateLocal, acquireRemote, abortIfSignalled }) {
  return defineTool({
    name: 'glob',
    description: `Find files whose paths match a glob pattern. Returns matching file paths — never directories — including hidden and ignored files (VCS metadata directories are excluded). Up to ${searchCaps.maxResults} paths come back in modification-time order; a larger result keeps the first ${searchCaps.maxResults} in modification-time order and says so (remote workspaces cannot spill the complete list; narrow the pattern or path to see more). This tool does not enumerate directory entries.`,
    parameters: {
      pattern: { type: 'string', required: true, description: 'Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). A pattern with no "/" matches the basename at any depth, so "*" and "*.ts" both search the whole tree; include a separator to anchor the depth.' },
      path: { type: 'string', description: 'Directory to search in. Defaults to the session workspace; a relative path resolves against it.' },
    },
    timeoutMs: searchCaps.timeoutMs,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        root: { type: 'string', required: true },
        paths: { type: 'array', required: true, items: { type: 'string' } },
      } },
      render: (_args, value) => [{ type: 'text', text: renderGlobPaths(value.paths, searchCaps.maxResults) }],
      presentationMeta: (_args, value) => {
        const page = globCardPage(value.paths, searchCaps.maxResults);
        return globSearchMeta(page, value.paths.length, searchCaps.maxMetaBytes);
      },
    },
    async execute(args, exec) {
      const input = parseGlobArgs(args);
      const cwd = toolCwd(exec);
      const route = routeByCwd(cwd);
      if (route.kind === 'local') return delegateLocal('glob', args, exec);
      abortIfSignalled(exec);
      const root = input.path === undefined ? route.remoteCwd : resolveRemotePath(input.path, route.remoteCwd, cwd);
      const cmd = buildRemoteGlobCommand(root, input.pattern);
      const matcher = rgGlobToRegExp(input.pattern);
      const { pool, conn } = await acquireRemote(ctx, route.hostId, exec.signal);
      try {
        const paths = [];
        const r = await searchOutput(conn, cmd, searchCaps, exec.signal, text => {
          for (const entry of iterateGlobOutput(text)) {
            const display = toWorkdirRelative(entry.path, route.remoteCwd);
            if (matcher.test(display)) paths.push(display);
          }
        });
        if (r.code !== 0) throw new SearchError('glob search failed on remote (exit ' + r.code + ', host ' + route.hostId + ')' + (r.stderr.trim() ? ': ' + r.stderr.trim().slice(0, 400) : ''), 'SEARCH_FAILED');
        return { root: input.path === undefined ? '.' : toWorkdirRelative(root, route.remoteCwd), paths };
      } catch (err) {
        throw searchErrorFor(err, route.hostId, 'glob', cmd);
      } finally {
        pool.release(conn);
      }
    },
    presentCall: presentGlobCall,
    presentResult: presentGlobResult,
  });
}

export function createGrepTool({ ctx, searchCaps, delegateLocal, acquireRemote, abortIfSignalled }) {
  return defineTool({
    name: 'grep',
    description: `Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file. Returns the first ${searchCaps.maxMatches} matches inline; a capped result keeps the head inline and says so (remote workspaces cannot save the complete match list; narrow pattern, path, or include to see more). Use read on a matched file for surrounding context.`,
    parameters: {
      pattern: { type: 'string', required: true, description: 'Regular expression to search for (ripgrep syntax).' },
      path: { type: 'string', description: 'File or directory to search. Defaults to the session workspace; a relative path resolves against it.' },
      include: { type: 'string', description: 'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.' },
    },
    timeoutMs: searchCaps.timeoutMs,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { matches: {
        type: 'array', required: true, items: {
          type: 'object', additionalProperties: false, properties: {
            path: { type: 'string', required: true },
            lineNumber: { type: 'integer', required: true },
            line: { type: 'string', required: true },
          },
        },
      } } },
      render: (_args, value) => [{ type: 'text', text: formatRetainedGrep(retainGrepMatches(value.matches, searchCaps.maxMatches, searchCaps.maxLineBytes)) }],
      presentationMeta: (_args, value) => grepSearchMeta(retainGrepMatches(value.matches, searchCaps.maxMatches, searchCaps.maxLineBytes), searchCaps.maxMetaBytes),
    },
    async execute(args, exec) {
      const input = parseGrepArgs(args);
      const cwd = toolCwd(exec);
      const route = routeByCwd(cwd);
      if (route.kind === 'local') return delegateLocal('grep', args, exec);
      abortIfSignalled(exec);
      const root = input.path === undefined ? route.remoteCwd : resolveRemotePath(input.path, route.remoteCwd, cwd);
      const cmd = buildRemoteGrepCommand(root, input.pattern, input.include);
      const { pool, conn } = await acquireRemote(ctx, route.hostId, exec.signal);
      try {
        const matches = [];
        let previous, display;
        const r = await searchOutput(conn, cmd, searchCaps, exec.signal, text => {
          for (const match of iterateGrepOutput(text)) {
            if (match.path !== previous) {
              previous = match.path;
              display = toWorkdirRelative(previous, route.remoteCwd);
            }
            match.path = display;
            matches.push(match);
          }
        });
        if (r.code === 2) {
          const stderr = r.stderr.trim();
          if (/invalid|error|usage/i.test(stderr)) throw new SearchError('grep pattern rejected by remote grep (host ' + route.hostId + '): ' + stderr.slice(0, 400), 'SEARCH_INVALID_PATTERN');
          throw new SearchError('grep search failed on remote (exit 2, host ' + route.hostId + '): ' + stderr.slice(0, 400), 'SEARCH_FAILED');
        }
        if (r.code !== 0 && r.code !== 1) throw new SearchError('grep search failed on remote (exit ' + r.code + ', host ' + route.hostId + ')' + (r.stderr.trim() ? ': ' + r.stderr.trim().slice(0, 400) : ''), 'SEARCH_FAILED');
        return { matches };
      } catch (err) {
        throw searchErrorFor(err, route.hostId, 'grep', cmd);
      } finally {
        pool.release(conn);
      }
    },
    presentCall: presentGrepCall,
    presentResult: presentGrepResult,
  });
}

