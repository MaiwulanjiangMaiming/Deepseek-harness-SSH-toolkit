#!/usr/bin/env node
// Offline comparisons: run "node scripts/bench-local.mjs" in each checkout.
// No remote machines, settings, account data or private SSH files are used.
// Timings report median milliseconds, not pass/fail thresholds.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { SshConn, SshPool } from '../src/ssh/pool.js';
import { buildSearchCaps, createGrepTool } from '../tools/search.js';
import { SshRemoteService } from '../src/remote/service.js';
import { encodeRemotePath, mapRemoteToLocal } from '../src/workspace/router.js';
import { installUiBridge, pageOf, remoteTextWindow } from '../src/compat/ui-bridge.js';
import { computeHunkDiffs } from '../tools/fs.js';
import { grepSearchMeta, SEARCH_META_MAX_BYTES } from '../src/tools/search-core.js';
import { executable, withOpenSftp } from '../test/openssh-fixture.mjs';

const median = samples => +samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(3);
async function measure(run, count = 5) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

async function upload() {
  // Separate process so previous fixtures do not bias the RSS reading.
  const chunk = Buffer.alloc(256 * 1024, 42);
  let peak = 0;
  const observe = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
  async function* data() {
    for (let i = 0; i < 512; i++) { observe(); yield chunk; }
  }
  let copies = 0;
  async function consume(source) {
    let size = 0;
    for await (const piece of Buffer.isBuffer(source) ? [source] : source) {
      size += piece.length;
      observe();
    }
    assert.equal(size, 128 * 1024 ** 2);
    copies++;
  }
  const fileUploads = { uploadStream: request => consume(request.data) };
  const agents = { get: () => ({ session: { header: { cwd: mapRemoteToLocal('example', '/fixture') } } }) };
  const fs = { stat() {}, listDir: async () => [], writeFileAtomic: (path, source) => consume(source) };
  const sshPool = { getHost: () => ({}), acquire: async () => ({ fs: async () => fs }), release() {} };
  installUiBridge({ inject([key], setup) {
    if (key === 'fileUploads') setup({ fileUploads, agents, sshPool });
  } });
  global.gc?.();
  const base = process.memoryUsage.rss();
  await fileUploads.uploadStream({ name: 'fixture.bin', data: data() });
  assert.equal(copies, 2);
  return +((peak - base) / 1024 ** 2).toFixed(1);
}

async function grepBurst() {
  // Simulate a fast sender that occasionally yields to the network. Track
  // the longest observed gap in a 1ms timer, including final parsing.
  const conn = new SshConn({ id: 'example' });
  const piece = Buffer.from('/fixture/file.txt:999:one line of sample text\n'.repeat(500));
  conn._execChannel = async () => {
    const stream = new PassThrough({ autoDestroy: false, highWaterMark: 65536 });
    stream.stderr = new PassThrough();
    stream.on('end', () => stream.emit('close', 0));
    setImmediate(async () => {
      for (let i = 0; i < 500; i++) {
        if (!stream.write(piece)) await once(stream, 'drain');
        if (i % 10 === 0) await tick();
      }
      stream.end();
    });
    return stream;
  };
  const tool = createGrepTool({
    ctx: {}, searchCaps: buildSearchCaps(), abortIfSignalled() {},
    acquireRemote: async () => ({ conn, pool: { release() {} } }),
  });
  const exec = { agent: { session: { header: { cwd: mapRemoteToLocal('example', '/fixture') } } } };
  const out = await tool.execute({ pattern: 'text' }, exec);
  assert.equal(out.matches.length, 250000);
  assert.equal(out.matches.at(-1).path, 'file.txt');
}

function directoryBurst() {
  const entries = Array.from({ length: 50_000 }, (_, i) => ({
    name: (i % 8 ? 'demo-' : '测试-') + (i * 9001 % 51803) + '-file.' + i, type: 'file', size: 123,
  }));
  const workspaceFiles = { config: { maxEntries: 1000 },
    list() {}, stat() {}, read() {}, readBytes() {}, changes() {}, relativePath() {} };
  const conn = { fs: async () => ({ listDir: async () => entries }) };
  const sshPool = { getHost: () => ({}), acquire: async () => conn, release() {} };
  installUiBridge({ inject([key], setup) {
    if (key === 'workspaceFiles') setup({ workspaceFiles, sshPool });
  } });
  const scope = { workspaceRoot: mapRemoteToLocal('example', '/fixture') };
  return async () => {
    const pages = await Promise.all(Array.from({ length: 8 }, () => workspaceFiles.list(scope, '.')));
    assert.ok(pages.every(page => page.entries.length === 1000 && page.truncated));
  };
}

async function longestTimerGap(run) {
  let latest = performance.now(), longest = 0;
  const observe = () => {
    const now = performance.now();
    longest = Math.max(longest, now - latest);
    latest = now;
  };
  const interval = setInterval(observe, 1);
  try {
    await run();
    observe();
    return longest;
  } finally { clearInterval(interval); }
}

async function main() {
  const result = { node: process.version };
  const entry = new URL('../index.js', import.meta.url).href;
  const code = 'const t=performance.now(); await import(' + JSON.stringify(entry) + '); console.log(performance.now()-t)';
  result.importMs = median(Array.from({ length: 11 }, () => Number(execFileSync(process.execPath,
    ['--input-type=module', '-e', code], { encoding: 'utf8' }))));
  const pool = new SshPool({ maxConnections: 1 });
  pool.conns.set('a', { busy: 0, leases: 0, lastUsed: Date.now(), dispose: async () => {} });
  result.reclaimIdleMs = await measure(() => pool._ensureCapacity({ id: 'b' }), 1);
  await pool.dispose();

  const ctx = new Context();
  const svc = new SshRemoteService(ctx, {});
  svc.env = { DSH_SSH_REMOTE_ROOT: '/fixture' };
  let lookups = 0;
  svc.setStoredResolver(id => { lookups++; return { id, name: 'example' }; });
  const entities = Array.from({ length: 2500 }, (_, i) => ({
    id: String(i), title: String(i), setTitle: async () => {},
    path: i % 2 ? '/fixture/h' + (i % 16) + '/' + encodeRemotePath('/project/' + i) : '/local/' + i,
  }));
  svc.resolveWorkspaceRegistry = () => ({ list: () => entities });
  result.workspace2500Ms = await measure(async () => {
    lookups = 0;
    assert.equal(svc.workspaceIdentities().states.length, 1250);
    await svc.titleMigration;
  }, 15);
  result.lookupCount = lookups;
  await ctx.fiber.dispose();

  const a = Array.from({ length: 1800 }, (_, i) => 'before ' + i + '\n').join('');
  const b = a.replaceAll('before', 'after');
  result.diff1800Ms = await measure(() => computeHunkDiffs('fixture', a, b), 3);
  const common = 'line\n'.repeat(850000);
  result.singleEdit850kMs = await measure(() => computeHunkDiffs('fixture', common + 'a\n', common + 'b\n'), 3);
  const items = Array.from({ length: 250 }, (_, i) => ({ path: 'file' + i, lineNumber: i + 1, line: '文'.repeat(650) }));
  result.grepCard250Ms = await measure(() => grepSearchMeta({ items, seen: items.length, truncated: false }, SEARCH_META_MAX_BYTES));

  for (const [key, run] of [['grep250k', grepBurst], ['directory50kEightPanels', directoryBurst()]]) {
    const gaps = [];
    result[key + 'Ms'] = await measure(async () => gaps.push(await longestTimerGap(run)), 5);
    result[key + 'LongestTimerGapMs'] = median(gaps);
  }
  const text = ('9'.repeat(31) + '\n').repeat(250000);
  result.slice8MBMs = await measure(() => assert.equal(pageOf(text, 1, 60, 8192).lines, 60));
  if (process.platform !== 'win32') {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bench-'));
    try {
      const path = join(dir, 'sample.log');
      await writeFile(path, text.repeat(12));
      const conn = { exec: async cmd => {
        const r = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 25000 });
        return { code: r.status, stdout: r.stdout, stderr: r.stderr };
      } };
      result.first60Of96MBMs = await measure(async () => {
        const page = await remoteTextWindow(conn, path, 1, 60, 8192);
        assert.equal(page?.lines, 60);
        assert.equal(page.eof, false);
      }, 3);
      result.first60WithExactCountMs = await measure(async () => {
        const page = await remoteTextWindow(conn, path, 1, 60, 8192, { includeTotal: true, sizeHint: text.length * 12 });
        assert.equal(page.total, 3000000);
      }, 3);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  if (executable) {
    await withOpenSftp(async ({ raw, fs, dir }) => {
      const small = Buffer.alloc(2048, 32);
      await writeFile(join(dir, 'small'), small);
      let operations = 0, requested = 0;
      const read = raw.read.bind(raw);
      raw.read = (h, buf, off, n, pos, cb) => { operations++; requested += n; return read(h, buf, off, n, pos, cb); };
      assert.deepEqual(await fs.readBytes('small', { length: 10 * 1024 ** 2 + 1, sizeHint: small.length }), small);
      result.read2KiB = { operations, requestedBytes: requested };
      const big = Buffer.alloc(8 * 1024 ** 2 + 37);
      for (let i = 0; i < big.length; i++) big[i] = i % 251;
      result.write8MiBDelay20Ms = await measure(() => fs.writeFileAtomic('big', big), 3);
      assert.equal(Buffer.compare(await readFile(join(dir, 'big')), big), 0);
    }, 20);
  }
  result.upload128MiBSampledRssDeltaMiB = Number(execFileSync(process.execPath,
    ['--expose-gc', process.argv[1], '--upload'], { encoding: 'utf8' }));
  return result;
}
console.log(process.argv[2] === '--upload' ? await upload() : JSON.stringify(await main(), null, 2));
