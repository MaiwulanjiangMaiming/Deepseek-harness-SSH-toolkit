// dsh-ssh-toolkit — client bundle runtime smoke test.
// The static self-check parses client.js but never calls apply(); this loads the
// bundle the way the module loader does and runs apply() against a stubbed cordis
// context, so a load-time crash (bad hook, missing guard, wrong ctx key) fails CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const element = (type, props, ...children) => ({ type, props, children });
const reactStub = {
  createElement: element,
  useState: () => [{}, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  Fragment: 'Fragment',
};
const zodStub = { z: { any: () => ({}) } };
const primitivesStub = new Proxy({}, {
  get: (target, key) => (typeof key === 'string' ? (props) => element(key, props) : undefined),
});
const requireStub = (id) => {
  if (id === 'react') return reactStub;
  if (id === 'zod') return zodStub;
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub;
  throw new Error('client.js required an unexpected module: ' + id);
};

let loaded = null;
const intervals = [];
globalThis.window = {
  setTimeout: (fn) => { fn(); return 1; },
  clearTimeout: () => {},
  setInterval: (fn) => { intervals.push(fn); return intervals.length; },
  clearInterval: () => {},
  localStorage: { getItem: () => null, setItem: () => {} },
};
window.__ModuleLoader__ = { load: (options) => { loaded = options; } };
(0, eval)(code);
assert.ok(loaded, 'window.__ModuleLoader__.load was not called');

// Minimal DOM: the bundle injects one stylesheet at load and the presence dots
// read workspace rows plus their title span.
function fakeRow(workspaceId, { title = null } = {}) {
  const attrs = new Map([['data-row-key', 'workspace:' + workspaceId]]);
  const titleNode = title === null ? null : {
    attrs: new Map(),
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; },
    setAttribute(name, value) { this.attrs.set(name, value); },
    hasAttribute(name) { return this.attrs.has(name); },
    removeAttribute(name) { this.attrs.delete(name); },
  };
  return {
    attrs,
    titleNode,
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; },
    setAttribute(name, value) { this.attrs.set(name, value); },
    hasAttribute(name) { return this.attrs.has(name); },
    removeAttribute(name) { this.attrs.delete(name); },
    children: [],
    querySelector(selector) { return selector.includes('_title') ? titleNode : null; },
  };
}

let rows = [];
globalThis.document = {
  body: {},
  documentElement: {},
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: () => {} },
  querySelectorAll: () => rows,
};
globalThis.MutationObserver = class {
  observe() {}
  disconnect() {}
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeCtx(ssh) {
  const effects = [];
  const slots = [];
  const ctx = {
    locale: {
      register: () => {},
      bind: () => (key, params) => (params ? key + JSON.stringify(params) : key),
      getSnapshot: () => ({ active: 'en' }),
    },
    effect(fn) { effects.push(fn()); },
    on() { return () => {}; },
    inject(deps, fn) { fn({ remote: { ssh } }); },
    slots: {
      inject(name, fn) { slots.push(name); try { fn(); } catch { /* generator bodies do not run here */ } },
      register() { return () => {}; },
    },
    remote: {
      $mount: () => Promise.resolve(),
      $on: () => () => {},
      $stream: () => ({ dispose: () => {}, [Symbol.asyncIterator]: async function* () {} }),
    },
    uiWorkspace: {},
  };
  return { ctx, effects, slots };
}

test('apply() runs against a stubbed context and registers its seams', () => {
  const { ctx, slots, effects } = makeCtx(undefined);
  const mod = loaded.factory(requireStub);
  assert.equal(typeof mod.apply, 'function');
  assert.doesNotThrow(() => mod.apply(ctx));
  assert.ok(slots.includes('settings.section'));
  assert.ok(slots.includes('tool.call.toolview'));
  assert.ok(slots.includes('conversation.hero.workspace.directoryFlow'));
  assert.ok(effects.length >= 2);
});

test('presence paint marks remote rows and clears them when the host state disappears', async () => {
  rows = [fakeRow('w1', { title: true }), fakeRow('w2', { title: true })];
  let states = [
    { workspaceId: 'w1', hostId: 'h1', hostName: 'build-box', status: 'online' },
    { workspaceId: 'w2', hostId: 'h2', hostName: 'devuser', status: 'offline' },
  ];
  const ssh = {
    workspaceIdentities: async () => ({
      ok: true,
      value: { states: states.map(({ status, ...identity }) => identity) },
    }),
    workspacePresence: async () => ({ ok: true, value: { states } }),
  };
  const { ctx } = makeCtx(ssh);
  loaded.factory(requireStub).apply(ctx);
  await tick();
  await tick();

  assert.equal(rows[0].getAttribute('data-ssh-presence'), 'online');
  assert.equal(rows[0].getAttribute('data-ssh-remote'), '');
  assert.equal(rows[0].titleNode.getAttribute('data-ssh-host'), 'build-box');
  assert.equal(rows[1].getAttribute('data-ssh-presence'), 'offline');
  assert.equal(rows[1].titleNode.getAttribute('data-ssh-host'), 'devuser');

  // The host dropped the remote workspace: the next poll paints it away.
  rows = [fakeRow('w2', { title: true })];
  rows[0].setAttribute('data-ssh-presence', 'offline');
  rows[0].setAttribute('data-ssh-remote', '');
  rows[0].titleNode.setAttribute('data-ssh-host', 'devuser');
  states = [{ workspaceId: 'w1', hostId: 'h1', hostName: 'build-box', status: 'online' }];
  await intervals[intervals.length - 1]();
  await tick();
  assert.equal(rows[0].hasAttribute('data-ssh-presence'), false);
  assert.equal(rows[0].hasAttribute('data-ssh-remote'), false);
  assert.equal(rows[0].titleNode.hasAttribute('data-ssh-host'), false);
});


test('new workspace identities paint the remote marker before a slow presence probe finishes', async () => {
  rows = [fakeRow('w1', { title: true })];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const ssh = {
    workspaceIdentities: async () => ({
      ok: true,
      value: { states: [{ workspaceId: 'w1', hostId: 'h1', hostName: 'build-box', remotePath: '/srv/app' }] },
    }),
    workspacePresence: () => pending,
  };
  const { ctx } = makeCtx(ssh);
  loaded.factory(requireStub).apply(ctx);
  await tick();
  await tick();
  assert.equal(rows[0].getAttribute('data-ssh-remote'), '');
  assert.equal(rows[0].titleNode.getAttribute('data-ssh-host'), 'build-box');
  assert.equal(rows[0].getAttribute('data-ssh-presence'), 'checking');

  release({
    ok: true,
    value: { states: [{ workspaceId: 'w1', hostId: 'h1', hostName: 'build-box', remotePath: '/srv/app', status: 'online' }] },
  });
  await tick();
  await tick();
  assert.equal(rows[0].getAttribute('data-ssh-presence'), 'online');
});

test('draft connection confirms the host-provided ticket and retries without saving', async () => {
  let fixture;
  const window = { __ModuleLoader__: { load: mod => { fixture = mod; } } };
  // Expose the controller in this in-memory bundle only.
  new Function('window', code.replace('return { apply: apply, inject: inject };', 'return { createController };'))(window);
  let attempts = 0;
  const confirmations = [];
  const controller = fixture.factory(requireStub).createController({}, () => ({
    testConnection: async () => ({ ok: true, value: ++attempts === 1
      ? { stage: 'host-key-unknown', host: 'draft.invalid', port: 2222, trustId: 'ticket', rawKeyBase64: 'abc', fingerprint: 'fp' }
      : { ok: true, banner: 'ok' } }),
    trustHostKey: async (...args) => { confirmations.push(args); return { ok: true }; },
  }), () => 'unavailable');
  controller.beginAdd();
  controller.patchForm({ name: 'Draft', host: 'draft.invalid', user: 'user', port: '2222' });
  await controller.testConnectionForm();
  await controller.trustAndRetry();
  await tick();
  assert.deepEqual(confirmations, [['ticket', 'abc', 'fp']]);
  assert.equal(attempts, 2);
  assert.equal(controller.store.getSnapshot().formTestResult.ok, true);
});

// Exercise the real settings slot and its injected RPC methods. Keep just the
// hook slots needed to render the footer between button clicks.
function mountFooter(t, ctx) {
  let slot;
  ctx.slots.register = (options, render) => {
    if (options.name === 'settings.section') slot = { options, render };
    return () => {};
  };
  const mod = loaded.factory(requireStub);
  mod.apply(ctx);
  t.mock.method(reactStub, 'useState', initial => [initial, () => {}]);
  const section = slot.render({ ...slot.options.inject(), useSshHosts: () => ({ hosts: {}, status: 'ready' }), t: key => key });
  const footer = section.children[0].children.find(el => el?.type?.name === 'UpdateFooter');
  assert.ok(footer);
  const states = [];
  let i;
  t.mock.method(reactStub, 'useState', initial => {
    const n = i++;
    if (!(n in states)) states[n] = initial;
    return [states[n], value => { states[n] = value; }];
  });
  t.mock.method(reactStub, 'useRef', initial => states[i++] ??= { current: initial });
  t.mock.method(reactStub, 'useEffect', effect => { effect(); });
  function render() {
    i = 0;
    const all = [];
    function collect(el) {
      if (!el || typeof el !== 'object') return;
      all.push(el);
      collect(el.props?.children);
      el.children?.forEach(collect);
    }
    collect(footer.type(footer.props));
    return key => all.find(el => el.children?.includes(key));
  }
  return render;
}

test('feedback links directly to a blank public issue before and after an up-to-date check', async t => {
  const { ctx } = makeCtx({
    checkUpdate: async () => ({ ok: true, value: {
      current: '1.4.14', latest: '1.4.14', updateAvailable: false, url: 'https://example.invalid/'
    } }),
  });
  const render = mountFooter(t, ctx);
  function assertFeedback(find) {
    const link = find('feedback.open');
    assert.equal(link.type, 'a');
    assert.equal(link.props.href, 'https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/issues/new');
    assert.equal(link.props.rel, 'noopener noreferrer');
    assert.equal(link.props.target, '_blank');
    assert.equal(link.props.title, 'feedback.hint');
  }
  assertFeedback(render());
  await tick();
  const find = render();
  assert.ok(find('upToDate'));
  assertFeedback(find);
});

test('SSH settings expose a release preview, cancel, one confirmation and restart feedback', async t => {
  const calls = [];
  const review = { current: '1.4.13', latest: '1.4.14', tag: 'v1.4.14', url: 'https://github.com/',
    notes: '<em>Release notes</em>', sha: 'b'.repeat(40), ticket: 'review-id', updateAvailable: true };
  const { ctx } = makeCtx({
    listHosts: async () => ({ ok: true, value: { hosts: {} } }),
    scanSshConfig: async () => ({ ok: true, value: { hosts: [] } }),
    checkUpdate: async (...args) => { calls.push(['check', ...args]); return { ok: true, value: review }; },
    refreshUpdate: async () => { calls.push(['refresh']); return { ok: true, value: review }; },
    installUpdate: async (...args) => {
      calls.push(['install', ...args]);
      return { ok: true, value: { ...review, status: 'restart', ticket: null } };
    },
  });
  const render = mountFooter(t, ctx);
  render();
  await tick();
  render()('update.check').props.onClick();
  await tick();
  assert.ok(render()('feedback.open'));
  render()('updateAvailable').props.onClick();
  const modal = render();
  assert.equal(modal(review.notes).type, 'div');
  assert.equal(modal(review.notes).props.dangerouslySetInnerHTML, undefined);
  modal('cancel').props.onClick();
  assert.equal(render()('update.confirm'), undefined);
  assert.deepEqual(calls, [['check'], ['refresh']]);
  render()('updateAvailable').props.onClick();
  const confirm = render()('update.confirm').props.onClick;
  confirm();
  confirm();
  await tick();
  assert.deepEqual(calls, [['check'], ['refresh'], ['install', 'review-id']]);
  assert.equal(render()('update.restart').props.role, 'status');
  assert.equal(render()('updateAvailable'), undefined);
  assert.ok(render()('feedback.open'));
});
