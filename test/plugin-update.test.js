import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { SshRemoteService } from '../src/remote/service.js';

const name = 'dsh-ssh-toolkit';
const repo = 'MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit';
const prefix = 'github:' + repo + '#';
const current = '1.4.14';
const target = '1.5.0';
const sha = 'a'.repeat(40);

function setup(t) {
  const ctx = new Context();
  t.after(() => ctx.dispose?.());
  const host = new SshRemoteService(ctx, {});
  host.version = current;
  const release = { tag_name: 'v' + target, draft: false, prerelease: false, body: 'First line\nSecond line' };
  const commit = { sha };
  const manifest = { name, version: target, dsh: { bundle: { patch: './cordis.patch.yml' } } };
  const bundle = { name, version: current, source: prefix + 'v' + current, installed: true,
    enabled: true, availability: 'profile', official: false };
  const calls = [], urls = [];
  host.fetchImpl = async (url, init) => {
    urls.push({ url, init });
    const path = url.slice(('https://api.github.com/repos/' + repo).length);
    const payload = path === '/releases/latest' ? release :
      path === '/commits/refs/tags/v' + target ? commit :
      path === '/contents/package.json?ref=' + sha ?
        { encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') } : null;
    return { ok: !!payload, json: async () => structuredClone(payload) };
  };
  const manager = {
    listBundles: async () => [bundle],
    installBundle: async (source, options) => {
      calls.push({ source, options });
      Object.assign(bundle, { source, version: options.expected.version, availability: 'profile' });
      return { application: 'restart-required' };
    },
  };
  host.updates.manager = manager;
  async function finish(preview) {
    const info = preview ?? await host.checkUpdate();
    const started = await host.installUpdate(info.ticket);
    assert.equal(started.status, 'installing');
    await host.updates.operation;
    return host.checkUpdate();
  }
  return { host, release, commit, manifest, bundle, calls, manager, urls, finish };
}

test('confirmation installs only the reviewed release from a tag and retains the restart result', async t => {
  const { host, calls, urls, finish, release } = setup(t);
  const preview = await host.checkUpdate();
  assert.equal(preview.notes, release.body);
  assert.equal(preview.sha, sha);
  assert.equal(calls.length, 0);
  const result = await finish(preview);
  assert.equal(result.status, 'restart');
  assert.equal((await host.refreshUpdate()).status, 'restart');
  assert.equal(result.ticket, null);
  assert.deepEqual(calls, [{ source: prefix + sha, options: { enabled: true, expected: { name, version: target } } }]);
  assert.ok(urls.every(({url, init}) => url.startsWith('https://api.github.com/repos/' + repo + '/') &&
    init.redirect === 'error' && init.signal && !init.headers.authorization));
  assert.equal(urls.filter(({url}) => url.endsWith('/releases/latest')).length, 2);
});

test('a pinned Git install can update again, preserving selection and hot reload status', async t => {
  const { manager, bundle, calls, finish } = setup(t);
  bundle.source = 'git+https://github.com/' + repo + '.git#' + 'b'.repeat(40);
  bundle.enabled = false;
  const apply = manager.installBundle;
  manager.installBundle = async (...args) => { await apply(...args); return { application: 'applied' }; };
  assert.equal((await finish()).status, 'applied');
  assert.equal(calls[0].options.enabled, false);
});

test('draft, prerelease, malformed and non-newer releases cannot issue tickets', async t => {
  const { host, release, calls } = setup(t);
  for (const changes of [{ draft: true }, { prerelease: true }, { tag_name: 'v' + target + '-rc.1' },
    { tag_name: 'v' + target + '/other' }, { tag_name: 'v' + current }, { tag_name: 'v1.4.11' }]) {
    Object.assign(release, { draft: false, prerelease: false }, changes);
    const info = await host.refreshUpdate();
    assert.equal(info.updateAvailable, false);
    assert.equal(info.ticket, undefined);
    assert.equal((await host.installUpdate(undefined)).status, 'stale');
  }
  assert.equal(calls.length, 0);
});

test('a client cannot supply a package spec, replay a ticket or confirm an expired check', async t => {
  const { host, calls } = setup(t);
  const preview = await host.checkUpdate();
  for (const forged of [null, '', prefix + sha, { spec: 'another-package' }, sha]) {
    assert.equal((await host.installUpdate(forged)).status, 'stale');
  }
  const refreshed = await host.refreshUpdate();
  assert.notEqual(preview.ticket, refreshed.ticket);
  assert.equal((await host.installUpdate(preview.ticket)).status, 'stale');
  host.updates.result.checkedAt -= 7 * 60 * 60 * 1000;
  assert.equal((await host.installUpdate(refreshed.ticket)).status, 'stale');
  assert.equal(calls.length, 0);
});

test('duplicate confirmation and refresh while running share one installation', async t => {
  const { manager, host, calls } = setup(t);
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  const apply = manager.installBundle;
  manager.installBundle = async (...args) => { await wait; return apply(...args); };
  const { ticket } = await host.checkUpdate();
  const a = await host.installUpdate(ticket);
  assert.equal((await host.installUpdate(ticket)).status, 'installing');
  assert.equal((await host.refreshUpdate()).status, 'installing');
  assert.equal(a.ticket, null);
  unblock();
  await host.updates.operation;
  assert.equal(calls.length, 1);
  assert.equal((await host.installUpdate(ticket)).status, 'stale');
});

test('moved tag, edited notes, invalid commit and disappeared release stop before install', async t => {
  for (const mutate of [
    x => { x.commit.sha = 'b'.repeat(40); },
    x => { x.release.body += ' a change'; },
    x => { x.commit.sha = 'main'; },
    x => { x.release.draft = true; },
    x => { x.host.fetchImpl = async () => { throw new Error('offline'); }; },
  ]) {
    const x = setup(t);
    const preview = await x.host.checkUpdate();
    mutate(x);
    assert.ok(['stale', 'unreachable'].includes((await x.finish(preview)).status));
    assert.equal(x.calls.length, 0);
  }
});

test('wrong package name, version or bundle definition stops before pnpm', async t => {
  for (const bad of [{ name: 'other' }, { version: current }, { dsh: {} }]) {
    const x = setup(t);
    Object.assign(x.manifest, bad);
    assert.equal((await x.finish()).status, 'invalid');
    assert.equal(x.calls.length, 0);
  }
});

test('local checkouts, other repositories and concurrently changed installs are never replaced', async t => {
  for (const change of [{ source: 'link:./local' }, { source: 'github:example/project#v' + current },
    { source: prefix + 'main' }, { source: prefix + 'v' + current + '&path:sub' },
    { version: '1.5.1' }, { readOnlyReason: 'management-required' }, { official: true }]) {
    const x = setup(t);
    Object.assign(x.bundle, change);
    assert.equal((await x.finish()).status, 'manual');
    assert.equal(x.calls.length, 0);
  }
});

test('management is optional and failed checks expose no private diagnostic strings', async t => {
  const x = setup(t);
  x.host.updates.manager = null;
  assert.equal((await x.finish()).status, 'manual');
  x.host.updates.manager = x.manager;
  x.manager.installBundle = async () => { throw new Error('private diagnostic'); };
  const failed = await x.finish(await x.host.refreshUpdate());
  assert.equal(failed.status, 'unchanged');
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic/);
});

test('approval and compatibility refusals do not uninstall, override checks or approve scripts', async t => {
  for (const [error, expected] of [[{ pendingBuilds: ['dependency'] }, 'approval'],
    [{ error: { code: 'incompatible-version' } }, 'incompatible']]) {
    const x = setup(t);
    x.manager.installBundle = async () => ({ application: 'failed', ...error });
    assert.equal((await x.finish()).status, expected);
    assert.equal(x.bundle.version, current);
  }
});

test('post-install activation failure restores the exact previous Git reference', async t => {
  const x = setup(t);
  const old = 'b'.repeat(40);
  x.bundle.source = prefix + old;
  const apply = x.manager.installBundle;
  x.manager.installBundle = async (...args) => {
    const result = await apply(...args);
    return args[0] === prefix + sha ? { application: 'failed' } : result;
  };
  assert.equal((await x.finish()).status, 'restored');
  assert.deepEqual(x.calls.map(c => c.source), [prefix + sha, prefix + old]);
  assert.equal(x.bundle.version, current);
});

test('if a failed install leaves a missing package, restore it and report recovery failures', async t => {
  for (const failRestore of [false, true]) {
    const x = setup(t);
    const apply = x.manager.installBundle;
    x.manager.installBundle = async (...args) => {
      if (args[0] === prefix + sha) {
        x.bundle.availability = 'missing';
        delete x.bundle.version;
        throw new Error('package manager failed');
      }
      if (failRestore) throw new Error('rollback failed');
      return apply(...args);
    };
    assert.equal((await x.finish()).status, failRestore ? 'restoreFailed' : 'restored');
  }
});

test('a failed install cannot roll back over a concurrent unrelated source', async t => {
  const x = setup(t);
  let attempts = 0;
  x.manager.installBundle = async () => {
    attempts++;
    x.bundle.source = 'link:./another-copy';
    return { application: 'failed' };
  };
  assert.equal((await x.finish()).status, 'verify');
  assert.equal(attempts, 1);
});
