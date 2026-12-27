// Deterministic SFTP packet ordering, memory bounds and DSH attachment replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SftpWrapper } from '../src/ssh/pool.js';
import { installUiBridge, writeRemoteUpload } from '../src/compat/ui-bridge.js';
import { mapRemoteToLocal } from '../src/workspace/router.js';

function readFixture(source) {
  const reads = [];
  let closes = 0;
  const fs = new SftpWrapper({ hostId: 'test' }, {
    open(p, flags, cb) { cb(null, 'handle'); },
    read(h, buf, off, length, pos, cb) {
      reads.push([pos, length]);
      // Return EOF before earlier data, and split DATA packets.
      const n = Math.max(0, Math.min(source.length - pos, length, 79));
      if (!n) return queueMicrotask(() => cb(null, 0));
      source.copy(buf, off, pos, pos + n);
      setImmediate(() => cb(null, n));
    },
    close(h, cb) { closes++; cb(null); },
  });
  return { fs, reads, closes: () => closes };
}

test('hinted SFTP reads avoid speculative ranges but still detect growth and short packets', async () => {
  const source = Buffer.alloc(3501);
  for (let i = 0; i < source.length; i++) source[i] = i % 251;
  const small = readFixture(source.subarray(0, 48));
  assert.equal((await small.fs.readBytes('/file', { length: 10_000_000, sizeHint: 48 })).length, 48);
  assert.deepEqual(small.reads, [[0, 48], [48, 1]]);
  const unknown = readFixture(source.subarray(0, 48));
  assert.equal((await unknown.fs.readBytes('/file', { length: 10_000_000 })).length, 48);
  assert.deepEqual(unknown.reads, [[0, 64 * 1024], [48, 64 * 1024 - 48]]);
  for (const sizeHint of [0, 1, 500, 3501, 3600, undefined]) {
    for (const [offset, length] of [[0, 10000], [2, undefined], [140, 901], [3499, 32], [4000, 10]]) {
      const { fs, closes } = readFixture(source);
      const bytes = await fs.readBytes('/file', { offset, length, chunk: 121, sizeHint });
      assert.deepEqual(bytes, source.subarray(offset, length == null ? undefined : offset + length));
      assert.equal(closes(), 1);
    }
  }
});

test('SFTP read failures and cancellation drain packets before closing', async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    let pending = 0, closed = 0;
    const fs = new SftpWrapper({ hostId: 'test' }, {
      open(p, flags, cb) { cb(null, 'handle'); },
      read(h, buf, off, length, pos, cb) {
        pending++;
        setImmediate(() => {
          pending--;
          if (abort) controller.abort();
          cb(abort ? null : new Error('read failed'), 1);
        });
      },
      close(h, cb) { assert.equal(pending, 0); closed++; cb(null); },
    });
    await assert.rejects(fs.readBytes('/f', { chunk: 512, signal: controller.signal }),
      abort ? { name: 'AbortError' } : /read failed/);
    assert.equal(closed, 1);
    await assert.rejects(fs.readBytes('/f', { pipeline: 0 }), RangeError);
  }
});

test('SFTP writes have bounded concurrency, drain and clean up before failed publication', async () => {
  for (const mode of ['ok', 'short', 'error', 'abort', 'collision', 'source failure']) {
    const controller = new AbortController();
    const events = [];
    const chunks = [];
    let pending = 0, max = 0;
    const fs = new SftpWrapper({ hostId: 'test' }, {
      stat(p, cb) { cb(Object.assign(new Error('missing'), { code: 2 })); },
      open(p, flag, permissions, cb) {
        assert.equal(flag, 'wx');
        assert.equal(permissions, 0o600);
        if (mode === 'collision') cb(new Error('already exists'));
        else cb(null, 'fixture');
      },
      write(h, buf, off, n, pos, cb) {
        max = Math.max(max, ++pending);
        setImmediate(() => {
          pending--;
          chunks.push([pos, buf[0], n]);
          if (mode === 'abort') controller.abort();
          if (mode === 'error') return cb(new Error('disk full'));
          cb(null, mode === 'short' ? n - 1 : n);
        });
      },
      close(h, cb) { assert.equal(pending, 0); events.push('close'); cb(null); },
      rename(from, to, cb) { events.push('publish'); cb(null); },
      unlink(p, cb) { events.push('unlink'); cb(null); },
    });
    async function* input() {
      for (let i = 0; i < 25; i++) {
        if (mode === 'source failure' && i === 5) throw new Error('source stopped');
        yield Buffer.alloc(64, i);
      }
    }
    const operation = fs.writeFileAtomic('/out', input(), { signal: controller.signal, exclusive: true });
    if (mode === 'ok') {
      await operation;
      assert.deepEqual(events, ['close', 'publish']);
      assert.equal(max, 8);
      assert.deepEqual(chunks, Array.from({ length: 25 }, (_, i) => [i * 64, i, 64]));
    } else {
      await assert.rejects(operation, mode === 'abort' ? { name: 'AbortError' } : { stage: 'sftp-write' });
      assert.deepEqual(events, mode === 'collision' ? [] : ['close', 'unlink']);
    }
  }
});

test('a cancelled queued upload returns before the first writer and cannot unblock later writers', { timeout: 3000 }, async () => {
  const start = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const fs = {
    stat() {},
    async writeFileAtomic(p, data) {
      calls.push(data);
      if (data === 'first') {
        start.resolve();
        await finish.promise;
      }
    },
  };
  const pool = { getHost: () => ({}), acquire: async () => ({ fs: () => fs }), release() {} };
  const upload = (value, signal) => writeRemoteUpload(pool, 'fixture', '/work', 'file', value, { signal });
  const first = upload('first');
  await start.promise;
  const controller = new AbortController();
  const queued = upload('cancelled', controller.signal);
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  const last = upload('last');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['first']);
  finish.resolve();
  await Promise.all([first, last]);
  assert.deepEqual(calls, ['first', 'last']);
});

async function uploadFixture(t, write, original) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'dsh-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => scratch);
  const service = { uploadStream: original };
  const agents = { get: id => id === 'local' ? undefined : { session: { header: { cwd: mapRemoteToLocal('fixture', '/work') } } } };
  const fs = { listDir: async () => [{ name: 'sample.bin' }], stat() {}, writeFileAtomic: write };
  const pool = { getHost: () => ({}), acquire: async () => ({ fs: async () => fs }), release() {} };
  installUiBridge({ inject([key], setup) {
    if (key === 'fileUploads') setup({ fileUploads: service, agents, sshPool: pool });
  } });
  return { scratch, service };
}

async function* reusedChunks(count) {
  const chunk = Buffer.alloc(128 * 1024);
  for (let i = 0; i < count; i++) yield chunk.fill(i);
}
async function collect(data) {
  if (Buffer.isBuffer(data)) return data;
  const chunks = [];
  for await (const chunk of data) {
    assert.ok(chunk.length <= 256 * 1024);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

test('large upload replays the same data after a name race and in the DSH receipt, then cleans up', async t => {
  const expected = Buffer.concat(Array.from({ length: 24 }, (_, i) => Buffer.alloc(128 * 1024, i)));
  let attempts = 0;
  const { service, scratch } = await uploadFixture(t, async (p, data, opts) => {
    assert.equal(opts.exclusive, true);
    assert.equal(typeof data[Symbol.asyncIterator], 'function');
    assert.equal(Buffer.compare(await collect(data), expected), 0);
    if (++attempts === 1) throw Object.assign(new Error('race'), { code: 'EEXIST' });
    assert.equal(p, '/work/sample (1).bin');
  }, async request => {
    assert.equal(Buffer.compare(await collect(request.data), expected), 0);
    return { name: request.name, receiptId: 'fixture' };
  });
  const result = await service.uploadStream({ sessionId: 'test', name: 'sample.bin', data: reusedChunks(24) });
  assert.deepEqual(result, { name: 'sample (1).bin', receiptId: 'fixture' });
  assert.equal(attempts, 2);
  assert.deepEqual(await readdir(scratch), []);
});

test('upload aborts and receipt failures remove the spool, and local input is forwarded untouched', async t => {
  const controller = new AbortController();
  const { service, scratch } = await uploadFixture(t, async (p, data, { signal }) => {
    if (signal) {
      for await (const chunk of data) {
        assert.ok(chunk.length);
        controller.abort();
      }
    } else {
      await collect(data);
    }
  }, async request => {
    if (request.sessionId === 'local') return request;
    throw new Error('receipt failure');
  });
  const request = { sessionId: 'local', data: reusedChunks(20) };
  assert.equal(await service.uploadStream(request), request);
  await assert.rejects(service.uploadStream({ data: reusedChunks(24), signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(await readdir(scratch), []);
  await assert.rejects(service.uploadStream({ data: reusedChunks(24) }), /receipt failure/);
  assert.deepEqual(await readdir(scratch), []);
});
