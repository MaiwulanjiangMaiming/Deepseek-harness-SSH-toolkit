import test from 'node:test';
import assert from 'node:assert/strict';
import { Context, Service } from '@deepseek-ai/cordis';
import { fileWatchers } from '../src/compat/file-watch.js';
import { sharedFileQueries, sortedDirectory } from '../src/ssh/file-queries.js';
import { installUiBridge, versionOf } from '../src/compat/ui-bridge.js';
import { mapRemoteToLocal } from '../src/workspace/router.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const target = { hostId: 'sample', localPath: '/local/file', remotePath: '/remote/file' };

test('identical reads share work only until settlement, scoped to one connection', async () => {
  let calls = 0;
  const conn = { fs: async () => ({
    stat: async p => { calls++; if (p === '/bad') throw new Error('missing'); return p; },
    listDir: async () => ++calls,
  }) };
  const query = sharedFileQueries();
  const answers = await Promise.all(Array.from({ length: 100 }, () => query(conn, 'stat', '/project')));
  assert.ok(answers.every(x => x === '/project'));
  assert.equal(calls, 1);
  await Promise.all([query(conn, 'stat', '/project'), query({ ...conn }, 'stat', '/project'),
    query(conn, 'listDir', '/project'), query(conn, 'stat', '/other')]);
  assert.equal(calls, 5);
  await assert.rejects(query(conn, 'stat', '/bad'), /missing/);
  await assert.rejects(query(conn, 'stat', '/bad'), /missing/);
  assert.equal(calls, 7);
});

test('large directory pages match stable native ordering across uneven runs and ties', async () => {
  const entries = Array.from({ length: 17_003 }, (_, id) => ({
    name: ['a', 'b', 'É', 'e\u0301', '目录', '🍏'][(id * 7) % 6] + (id % 71), id,
  }));
  const original = entries.slice();
  const compare = (a, b) => a.name.localeCompare(b.name);
  const expected = entries.slice().sort(compare);
  let yielded = false;
  setImmediate(() => { yielded = true; });
  for (const limit of [1, 512, 4096, 8193, undefined, 20_000, 0]) {
    const page = await sortedDirectory(entries, compare, limit);
    assert.ok(yielded);
    assert.deepEqual(page, expected.slice(0, limit));
  }
  assert.deepEqual(await sortedDirectory([], compare), []);
  assert.deepEqual(entries, original);
});

test('concurrent directory reads share sorting until it settles, including failed sorts', async () => {
  let reads = 0, sorts = 0;
  const conn = { fs: () => ({ listDir: () => [++reads] }) };
  const query = sharedFileQueries(async entries => {
    sorts++;
    await tick();
    if (sorts === 1) throw Error('retry');
    return entries;
  });
  const run = () => Promise.all(Array.from({ length: 8 }, () => query(conn, 'listDir', '/example')));
  await assert.rejects(run(), /retry/);
  for (const [entry] of await run()) assert.equal(entry, 2);
  assert.deepEqual([reads, sorts], [2, 2]);
});

test('watchers share polling, retain last good state on failures and cancel independently', async t => {
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = { fn, ms, args };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  let info = { mtime: 1, size: 7 };
  let calls = 0;
  const monitor = fileWatchers(async () => {
    calls++;
    if (info instanceof Error) throw info;
    return info;
  }, versionOf);
  const nextPoll = async delay => {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    timers.delete(timer);
    assert.equal(timer.ms, delay);
    await timer.fn(...timer.args);
  };
  const ac = new AbortController();
  const first = monitor.changes(target, ac.signal);
  const second = monitor.changes({ ...target, localPath: '/second/file' });
  for (const watcher of [first, second]) assert.equal((await watcher.next()).value.kind, 'ready');
  assert.equal(calls, 1);
  const one = first.next();
  const two = second.next();
  info = new Error('timeout');
  await nextPoll(3000);
  await nextPoll(6000);
  info = { mtime: 1, size: 7 };
  await nextPoll(12000);
  info = { mtime: 2, size: 8 };
  await nextPoll(3000);
  assert.equal((await one).value.change.version, versionOf(info));
  assert.equal((await two).value.change.absolutePath, '/second/file');
  ac.abort();
  assert.equal((await first.next()).done, true);
  info = undefined;
  await nextPoll(3000);
  assert.equal((await second.next()).value.kind, 'change');
  // Recreation can have the same size and mtime token as a missing file.
  info = { mtime: 0, size: 0 };
  await nextPoll(3000);
  assert.equal((await second.next()).value.kind, 'change');
  const pending = second.next();
  monitor.dispose();
  assert.equal((await pending).done, true);
  assert.equal(timers.size, 0);
  assert.equal((await monitor.changes(target).next()).done, true);
});

test('only the last subscriber leaving cancels a queued connection, and a late read cannot restart polling', async () => {
  let finish, signal;
  const monitor = fileWatchers((_, s) => new Promise(r => { signal = s; finish = r; }), versionOf);
  const iterator = monitor.changes(target);
  const other = monitor.changes(target);
  await iterator.next();
  await other.next();
  await iterator.return();
  assert.equal(signal.aborted, false);
  await other.return();
  assert.equal(signal.aborted, true);
  finish({ mtime: 10 });
  await tick();
  monitor.dispose();
});

test('real Cordis reload restores inherited methods, stops watchers and keeps later wrappers', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  class Files extends Service {
    constructor() { super(ctx, 'workspaceFiles'); }
    list() { return 'local'; }
    read() {}
    stat() {}
    readBytes() {}
    changes() {}
    relativePath() {}
  }
  const files = new Files();
  const raw = { stat: async () => ({ size: 1, mtime: 2 }) };
  const connection = { fs: async () => raw };
  class Pool extends Service {
    constructor() { super(ctx, 'sshPool'); }
    getHost() { return {}; }
    async acquire() { return connection; }
    release() {}
  }
  new Pool();
  const subprocess = new Service(ctx, 'subprocess');
  const uploads = new Service(ctx, 'fileUploads');
  const terminals = new Service(ctx, 'terminalController');
  new Service(ctx, 'agents');
  const original = () => 'original';
  subprocess.spawnTerminal = uploads.uploadStream = terminals.spawn = terminals.environment = original;
  for (let i = 0; i < 2; i++) {
    const registration = ctx.plugin(installUiBridge);
    await registration;
    await tick();
    assert.equal(await files.list({}, 'file'), 'local');
    assert.equal(files.__dshSshToolkitBridge, true);
    assert.notEqual(uploads.uploadStream, original);
    assert.notEqual(terminals.spawn, original);
    assert.notEqual(subprocess.spawnTerminal, original);
    const watcher = files.changes({ workspaceRoot: mapRemoteToLocal('sample', '/project') }, 'file');
    assert.equal((await watcher.next()).value.kind, 'ready');
    const pending = watcher.next();
    const later = () => 'later';
    if (i) files.read = later;
    await registration.dispose();
    assert.equal((await pending).done, true);
    assert.equal(files.__dshSshToolkitBridge, undefined);
    assert.equal(files.list, Files.prototype.list);
    assert.equal(files.read, i ? later : Files.prototype.read);
    for (const method of [subprocess.spawnTerminal, uploads.uploadStream, terminals.spawn, terminals.environment]) {
      assert.equal(method, original);
    }
  }
});
