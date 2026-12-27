import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { installTerminalLabels, installUiBridge } from '../src/compat/ui-bridge.js';
import { SshRemoteService } from '../src/remote/service.js';
import { mapRemoteToLocal } from '../src/workspace/router.js';

const root = mapRemoteToLocal('sample', '/project');
const local = rootDir => ({ host: { kind: 'local' }, rootDir });
const native = { host: { kind: 'exec-host', id: 'native' }, rootDir: root };
const scope = { roots: [native, local(path.dirname(root)), local(root)] };
const file = { path: path.join(root, 'demo.txt') };
const signal = new AbortController().signal;

function fixture() {
  const calls = [], delegated = [];
  const fs = {
    stat(p) {
      calls.push(p);
      if (p === '/project/missing') return;
      return { type: p === '/project' ? 'directory' : 'file', size: 5, mtime: 1 };
    },
    listDir(p) {
      calls.push(p);
      return [{ type: 'file', name: 'demo.txt', size: 5 }];
    },
    readBytes(p, { offset, length }) {
      calls.push(p);
      return Buffer.from('hello').subarray(offset, offset + length);
    },
  };
  const conn = {
    fs: () => fs,
    exec: async cmd => cmd.includes('rg --no-config')
      ? { code: 0, stdout: 'demo.txt\0' } : { code: 0, stdout: 'hi\n', stderr: '1' },
  };
  const pool = {
    getHost(id) { assert.equal(id, 'sample'); return {}; },
    acquire: async () => conn,
    release() {},
  };
  const service = { config: { maxBytes: 3, maxFileBytes: 5, maxLines: 2 } };
  for (const name of ['list', 'stat', 'read', 'readBytes', 'relativePath', 'search']) {
    service[name] = (...args) => { delegated.push([name, ...args]); return 'original'; };
  }
  service.changes = async function* (...args) { delegated.push(['changes', ...args]); yield 'original'; };
  installUiBridge({ inject([key], setup) {
    if (key === 'workspaceFiles') setup({ workspaceFiles: service, sshPool: pool });
  } });
  return { service, calls, delegated, fs };
}

test('0.4 Files matches the most specific authorized local root and translates locations', async () => {
  const { service, calls, delegated } = fixture();
  const listing = await service.list(scope, { path: root }, signal);
  assert.equal(listing.path, '');
  assert.equal(listing.entries[0].name, 'demo.txt');
  assert.equal((await service.stat(scope, file, signal)).absolutePath, file.path);
  assert.equal((await service.read(scope, file, {}, signal)).text, 'hi');
  const search = await service.search(scope, { path: root }, { query: 'dem' }, signal);
  assert.deepEqual(search.matches, [{ path: 'demo.txt', type: 'file' }]);
  await service.stat(scope, { path: path.join(root, '..notes') }, signal);
  assert.deepEqual(calls, ['/project', '/project/demo.txt', '/project/demo.txt', '/project', '/project/..notes']);
  assert.deepEqual(delegated, []);
});

test('0.3 search takes no directory argument and keeps the original local call signature', async () => {
  const { service, calls, delegated } = fixture();
  const request = { query: 'demo' };
  const result = await service.search({ workspaceRoot: root }, request, signal);
  assert.deepEqual(result.matches, [{ path: 'demo.txt', type: 'file' }]);
  assert.deepEqual(calls, ['/project']);
  const plain = { workspaceRoot: path.dirname(root) };
  assert.equal(await service.search(plain, request, signal), 'original');
  assert.deepEqual(delegated, [['search', plain, request, signal]]);
});

test('0.4 delegates native hosts, unauthorized roots and local paths unchanged, including streams', async () => {
  const { service, calls, delegated } = fixture();
  const foreign = { ...file, hostId: 'native' };
  const request = { query: 'abc' };
  const options = { baseFile: file.path };
  assert.equal(await service.search(scope, foreign, request, signal), 'original');
  assert.equal(await service.readBytes(scope, { path: 'demo', hostId: 'native' }, options, signal), 'original');
  assert.equal(await service.stat({ roots: [native] }, file, signal), 'original');
  assert.equal(await service.list(scope, { path: path.dirname(root) }, signal), 'original');
  assert.equal(await service.read(scope, { path: 'relative' }, {}, signal), 'original');
  assert.equal((await service.changes(scope, foreign, signal).next()).value, 'original');
  assert.equal(delegated[0][1], scope);
  assert.equal(delegated[0][2], foreign);
  assert.equal(delegated[0][3], request);
  assert.equal(delegated[1][3], options);
  assert.deepEqual(delegated.map(([name]) => name), ['search', 'readBytes', 'stat', 'list', 'read', 'changes']);
  assert.deepEqual(calls, []);
});

test('0.4 byte ranges honor the page cap, whole-file cap and relative attachment boundary', async () => {
  const { service, fs, calls } = fixture();
  const baseFile = path.join(root, 'docs', 'readme.md');
  const result = await service.readBytes(scope, { path: '../demo.txt' }, { baseFile, range: { offset: 1 } }, signal);
  assert.equal(result.absolutePath, file.path);
  assert.equal(result.data.toString(), 'ell');
  assert.equal(result.eof, false);
  assert.deepEqual(calls, ['/project/docs/readme.md', '/project/demo.txt', '/project/demo.txt']);
  assert.equal((await service.readBytes(scope, file, {}, signal)).data.toString(), 'hello');
  const count = calls.length;
  for (const p of [file.path, 'file:demo', 'C:\\demo', '', 'x\0y']) {
    await assert.rejects(service.readBytes(scope, { path: p }, { baseFile }, signal), { code: 'gateway/bad-request' });
  }
  await assert.rejects(service.readBytes(scope, { path: '../../demo' }, { baseFile }, signal),
    { code: 'workspace-file/outside-workspace' });
  for (const range of [{ offset: -1 }, { offset: Number.MAX_SAFE_INTEGER, length: 1 }, { length: 0 }]) {
    await assert.rejects(service.readBytes(scope, file, { range }, signal), { code: 'gateway/bad-request' });
  }
  await assert.rejects(service.readBytes(scope, file, { range: { length: 4 } }, signal), { code: 'workspace-file/too-large' });
  assert.equal(calls.length, count);
  await assert.rejects(service.readBytes(scope, { path: 'demo' }, { baseFile: path.join(root, 'missing') }, signal),
    { code: 'workspace-file/not-found' });
  await assert.rejects(service.stat(scope, { path: root }, signal), { code: 'workspace-file/not-regular-file' });
  fs.stat = () => ({ type: 'file', size: 10 });
  await assert.rejects(service.readBytes(scope, file, {}, signal), { code: 'workspace-file/too-large' });
});

test('0.4 file watcher emits nested update and deletion events and releases on cancellation', async t => {
  let poll;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => { poll = () => fn(...args); });
  const { service, fs } = fixture();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const it = service.changes(scope, file, controller.signal);
  assert.deepEqual((await it.next()).value, { kind: 'ready' });
  await tick();
  fs.stat = () => ({ type: 'file', size: 12, mtime: 2 });
  await poll();
  assert.deepEqual((await it.next()).value, { kind: 'change', change: { absolutePath: file.path, version: 'sftp:2:12' } });
  fs.stat = () => undefined;
  await poll();
  assert.deepEqual((await it.next()).value, { kind: 'change', change: { absolutePath: file.path, absent: true } });
  controller.abort();
  assert.equal((await it.next()).done, true);
});

test('sidebar resolves the active default environment, skipping stale and missing paths', t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const service = new SshRemoteService(ctx, {});
  service.setStoredResolver(id => id === 'sample' ? { name: 'Example' } : undefined);
  const entities = [
    { id: 'new', title: 'custom', defaultEnvironmentId: 'working', path: '/old' },
    { id: 'removed', defaultEnvironmentId: 'gone', path: root },
    { id: 'local', defaultEnvironmentId: 'local', path: root },
    { id: 'old', path: root },
  ];
  service.resolveWorkspaceRegistry = () => ({
    list: () => entities,
    environments: { mainDirectory(id) {
      if (id === 'gone') throw Error('missing');
      return id === 'working' ? root : '/local';
    } },
  });
  assert.deepEqual(service.workspaceIdentities().states, ['new', 'old'].map(workspaceId => ({
    workspaceId, hostId: 'sample', hostName: 'Example', remotePath: '/project',
  })));
});

test('cold uploads resolve the live directory, respect native hosts and reject mid-stream switches', async () => {
  let cwd = root, host;
  const writes = [], original = [];
  const agent = {
    session: { header: { cwd: '/old' } },
    ctx: { get: () => ({ get: () => cwd, host: () => host }) },
  };
  const service = {
    resolveAgent: async id => { assert.equal(id, 'demo'); return agent; },
    uploadStream: request => { original.push(request); return request.name; },
  };
  const fs = { stat() {}, writeFileAtomic(p) { writes.push(p); } };
  const pool = { getHost: () => ({}), acquire: () => ({ fs: () => fs }), release() {} };
  installUiBridge({ inject([key], setup) {
    if (key === 'fileUploads') setup({ fileUploads: service, agents: new Map(), sshPool: pool });
  } });
  const request = { sessionId: 'demo', name: 'image.png', data: [Buffer.from('ok')], signal };
  assert.equal(await service.uploadStream(request), 'image.png');
  host = { id: 'native' };
  await service.uploadStream(request);
  assert.equal(original[1], request);
  host = undefined;
  agent.session.header.origin = 'subagent';
  await service.uploadStream(request);
  assert.equal(original[2], request);
  delete agent.session.header.origin;
  const data = (async function* () { yield Buffer.from('ok'); cwd = '/local'; })();
  await assert.rejects(service.uploadStream({ ...request, data }), /Workspace changed/);
  assert.deepEqual(writes, ['/project/image.png']);
  assert.equal(original.length, 3);
});

test('terminal labels follow the returned cwd without relabeling native or closed sessions', async () => {
  let host, closed = false;
  const agent = { session: { header: { cwd: root } }, ctx: { get: () => ({
    host: () => host, get() { if (closed) throw Error('disposed'); return root; },
  }) } };
  const controller = installTerminalLabels({
    spawn: async () => ({ info: { cwd: root, title: 'shell' } }),
    environment: () => ({ cwd: '/local' }),
  }, { getHost: () => ({ name: 'Example' }) });
  assert.deepEqual((await controller.spawn(agent)).info, { cwd: '/project', title: 'Example' });
  assert.deepEqual(controller.environment(agent), { cwd: '/local' });
  host = { id: 'native' };
  assert.equal((await controller.spawn(agent)).info.cwd, root);
  host = undefined;
  closed = true;
  assert.equal((await controller.spawn(agent)).info.title, 'shell');
});
