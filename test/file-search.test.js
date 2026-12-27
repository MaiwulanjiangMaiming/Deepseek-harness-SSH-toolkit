import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { searchRemoteFiles } from '../src/compat/file-search.js';

function fixture(exec) {
  return { fs: () => ({ stat: async () => ({ type: 'directory' }) }), exec };
}

test('Files search uses literal exclusions, infers directories, and orders results shallowest first', async () => {
  const commands = [];
  const conn = fixture(async (cmd, options) => {
    assert.equal(options.cwd, "/work/it's a dir");
    // Inspect the shell arguments without installing or running rg.
    const argv = execFileSync('/bin/sh', ['-c', cmd.replace(/^exec rg /, "printf '%s\\n' ")],
      { encoding: 'utf8' }).trim().split('\n');
    commands.push(argv);
    return { code: 0, stdout: 'src/lib/alpha.txt\0src/a.txt\0src/lib/beta.txt\0SRC.txt\0src/other.txt\0' };
  });
  const request = { query: '  srC ', includeHidden: true, respectGitignore: true,
    excludedPaths: ["a'b/[*]!?.txt", '$(echo injected)'] };
  assert.deepEqual(await searchRemoteFiles(conn, "/work/it's a dir", request), {
    matches: [{ path: 'SRC.txt', type: 'file' }, { path: 'src', type: 'directory' }],
    incomplete: false, truncated: false,
  });
  const [argv] = commands;
  assert.ok(argv.includes('--no-config') && argv.includes('--null') && argv.includes('--hidden'));
  assert.ok(!argv.includes('--no-ignore') && !argv.includes('--sort=path'));
  assert.ok(argv.includes('--glob=!.git') && argv.includes('--glob=!.jj'));
  assert.ok(argv.includes("--glob=!/a'b/\\[\\*\\]\\!\\?.txt") && argv.includes('--glob=!$(echo injected)'));
  assert.deepEqual(await searchRemoteFiles(conn, "/work/it's a dir", { query: 'SRC/l' }, { maxResults: 2 }), {
    matches: [{ path: 'src/lib', type: 'directory' }, { path: 'src/lib/alpha.txt', type: 'file' }],
    incomplete: false, truncated: true,
  });
  assert.ok(commands[1].includes('--no-ignore') && !commands[1].includes('--hidden'));
});

test('Files search closes oversized streams, retries in path order, and preserves split UTF-8 and newlines', async () => {
  let calls = 0, closed = 0;
  const conn = fixture();
  conn.execStream = async function* (cmd) {
    const sorted = ++calls === 2;
    assert.equal(cmd.includes('--sort=path'), sorted);
    try {
      const text = sorted ? 'a/中文\n1\0b/中文2\0c/中文3\0' : 'z/中文1\0y/中文2\0x/中文3\0';
      for (const byte of Buffer.from(text)) yield { stream: 'stdout', chunk: Buffer.from([byte]) };
      assert.fail('expected an early stop after maxEntries + 1');
    } finally { closed++; }
  };
  assert.deepEqual(await searchRemoteFiles(conn, '/work', { query: '中文' }, { maxEntries: 2 }), {
    matches: [{ path: 'a/中文\n1', type: 'file' }, { path: 'b/中文2', type: 'file' }],
    incomplete: true, truncated: false,
  });
  assert.equal(closed, 2);
});

test('Files search distinguishes empty, partial, invalid and failed listings', async () => {
  const req = { query: 'a' };
  const run = code => searchRemoteFiles(fixture(async () => ({
    code, stdout: code === 1 ? '' : '/a\0../a\0folder/../../a\0a\0',
  })), '/work', req);
  assert.deepEqual(await run(1), { matches: [], incomplete: false, truncated: false });
  assert.deepEqual(await run(2), { matches: [{ path: 'a', type: 'file' }], incomplete: true, truncated: false });
  await assert.rejects(run(127), { code: 'workspace-file/search-failed', message: /ripgrep/ });
  await assert.rejects(run(4), { code: 'workspace-file/search-failed' });
  await assert.rejects(searchRemoteFiles({}, '/work', { query: '  ' }), { code: 'gateway/bad-request' });
  for (const [info, code] of [[undefined, 'not-found'], [{ type: 'file' }, 'not-directory']]) {
    const conn = { fs: () => ({ stat: async () => info }) };
    await assert.rejects(searchRemoteFiles(conn, '/work', req), { code: 'workspace-file/' + code });
  }
});

test('Files search preserves cancellation reasons and forwards the deadline to the SSH channel', async () => {
  const ac = new AbortController();
  const reason = new Error('user cancelled');
  const conn = fixture(async () => { ac.abort(reason); throw Error('transport stopped'); });
  await assert.rejects(searchRemoteFiles(conn, '/work', { query: 'a' }, {}, ac.signal), err => err === reason);
  await assert.rejects(searchRemoteFiles({}, '/work', { query: 'a' }, {}, ac.signal), err => err === reason);
  const slow = fixture((_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Error('transport stopped')), { once: true });
  }));
  await assert.rejects(searchRemoteFiles(slow, '/work', { query: 'a' }, { timeoutMs: 15 }),
    { code: 'workspace-file/search-failed', message: /timed out/ });
});
