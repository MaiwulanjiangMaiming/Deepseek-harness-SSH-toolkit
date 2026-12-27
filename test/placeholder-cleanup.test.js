// installPlaceholderCleanup: deleting a workspace record cleans up the local placeholder directory.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, access, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installPlaceholderCleanup } from '../index.js';
import { mapRemoteToLocal } from '../src/workspace/router.js';

function makeCtx() {
  const handlers = [];
  return {
    handlers,
    on(evt, h) { handlers.push([evt, h]); return () => {}; },
    effect() { return () => {}; },
  };
}

// Each test creates an isolated temp placeholder root via mkdtemp; collect and remove them all
// after the suite so no temp directories are left behind.
const createdRoots = [];
after(async () => {
  await Promise.all(createdRoots.map((r) => rm(r, { recursive: true, force: true })));
});

test('put records id→path; deleted triggers rm (only inside placeholder root)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-ssh-cleanup-'));
  createdRoots.push(root);
  const removed = [];
  const ctx = makeCtx();
  const inst = installPlaceholderCleanup(ctx, {
    placeholderRoot: root,
    rm: async (p, opts) => { removed.push({ p, opts }); },
  });
  const [evt, handler] = ctx.handlers[0];
  assert.equal(evt, 'domain/changed');
  const wsId = 'ws-1';
  const localPath = mapRemoteToLocal('h1', '/abc', { DSH_SSH_REMOTE_ROOT: root });
  handler({ domain: 'workspace', table: 'workspaces', operation: 'put', key: wsId, value: { path: localPath } });
  assert.equal(inst.byWorkspace.get(wsId), localPath);
  handler({ domain: 'workspace', table: 'workspaces', operation: 'deleted', key: wsId });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(removed.length, 1);
  assert.equal(removed[0].p, localPath);
  assert.equal(removed[0].opts, undefined);
  assert.equal(inst.byWorkspace.has(wsId), false);
});

test('events outside placeholder root / other domains are ignored', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-ssh-cleanup-'));
  createdRoots.push(root);
  const removed = [];
  const ctx = makeCtx();
  const inst = installPlaceholderCleanup(ctx, { placeholderRoot: root, rm: async (p) => removed.push(p) });
  const handler = ctx.handlers[0][1];
  handler({ domain: 'session', table: 'sessions', operation: 'deleted', key: 'x' });
  handler({ domain: 'workspace', table: 'workspaces', operation: 'put', key: 'w', value: { path: '/elsewhere/x' } });
  handler({ domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 'w' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(removed.length, 0);
  assert.equal(inst.byWorkspace.size, 0);
});

test('create/delete operation words are also supported', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-ssh-cleanup-'));
  createdRoots.push(root);
  const removed = [];
  const ctx = makeCtx();
  installPlaceholderCleanup(ctx, { placeholderRoot: root, rm: async (p) => removed.push(p) });
  const handler = ctx.handlers[0][1];
  const localPath = mapRemoteToLocal('h1', '/xyz', { DSH_SSH_REMOTE_ROOT: root });
  handler({ domain: 'workspace', table: 'workspaces', operation: 'create', key: 'w2', record: { path: localPath } });
  handler({ domain: 'workspace', table: 'workspaces', operation: 'delete', key: 'w2' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(removed.length, 1);
  assert.equal(removed[0], localPath);
});

test('deleting a workspace only removes empty, canonical SSH placeholders', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-ssh-cleanup-'));
  createdRoots.push(root);
  const ctx = makeCtx();
  installPlaceholderCleanup(ctx, { placeholderRoot: root });
  const handler = ctx.handlers[0][1];
  const remove = async directory => {
    const event = { domain: 'workspace', table: 'workspaces', key: 'example' };
    handler({ ...event, operation: 'put', value: { path: directory } });
    await handler({ ...event, operation: 'deleted' });
  };
  const env = { DSH_SSH_REMOTE_ROOT: root };
  const empty = mapRemoteToLocal('sample', '/empty', env);
  const nonempty = mapRemoteToLocal('sample', '/project', env);
  const unrelated = path.join(root, 'sample', 'ordinary');
  for (const directory of [empty, nonempty, unrelated]) await mkdir(directory, { recursive: true });
  const file = path.join(nonempty, 'notes.txt');
  await writeFile(file, 'local copy');
  for (const directory of [empty, nonempty, unrelated]) await remove(directory);
  await assert.rejects(access(empty), { code: 'ENOENT' });
  await access(unrelated);
  assert.equal(await readFile(file, 'utf8'), 'local copy');
});

test('default placeholder root follows DSH_SSH_REMOTE_ROOT', () => {
  const previous = process.env.DSH_SSH_REMOTE_ROOT;
  process.env.DSH_SSH_REMOTE_ROOT = '/tmp/dsh-cleanup-custom-root';
  try {
    const inst = installPlaceholderCleanup(makeCtx(), {});
    assert.equal(inst.placeholderRoot, '/tmp/dsh-cleanup-custom-root');
  } finally {
    if (previous === undefined) delete process.env.DSH_SSH_REMOTE_ROOT;
    else process.env.DSH_SSH_REMOTE_ROOT = previous;
  }
});
