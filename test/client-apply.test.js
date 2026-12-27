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
  useMemo: compute => compute(),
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
  setTimeout: (fn) => { queueMicrotask(fn); return 1; },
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

test('a partial presence response retries once, and disposal cancels a queued retry', async t => {
  rows = [fakeRow('ready'), fakeRow('slow')];
  const timers = new Map();
  t.mock.method(window, 'setTimeout', (fn, delay) => {
    const timer = { delay, fn };
    timers.set(timer, delay);
    return timer;
  });
  t.mock.method(window, 'clearTimeout', id => timers.delete(id));
  async function fire(delay) {
    assert.deepEqual([...timers.values()], [delay]);
    const timer = timers.keys().next().value;
    timers.delete(timer);
    timer.fn();
    await tick();
  }
  const identities = ['ready', 'slow'].map(id => ({ workspaceId: id, hostId: id, hostName: id }));
  let probes = 0;
  const { ctx, effects } = makeCtx({
    workspaceIdentities: async () => ({ ok: true, value: { states: identities } }),
    workspacePresence: async () => {
      const pending = ++probes !== 2;
      return { ok: true, value: { pending, states: [
        { ...identities[0], status: 'online' },
        { ...identities[1], status: pending ? 'checking' : 'offline' },
      ] } };
    },
  });
  const status = () => rows.map(row => row.getAttribute('data-ssh-presence'));
  loaded.factory(requireStub).apply(ctx);
  await tick();
  await fire(1000);
  assert.deepEqual(status(), ['online', 'checking']);
  await intervals.at(-1)();
  assert.equal(probes, 1);
  await fire(3000);
  assert.deepEqual(status(), ['online', 'offline']);
  assert.equal(timers.size, 0);
  await intervals.at(-1)();
  assert.deepEqual([...timers.values()], [3000]);
  for (const dispose of effects) dispose?.();
  assert.equal(timers.size, 0);
  assert.deepEqual(status(), [null, null]);
  await intervals.at(-1)();
  assert.equal(probes, 3);
});

test('collapsed successful Bash cards skip terminal output and result serialization', t => {
  rows = [];
  const { ctx, effects } = makeCtx();
  let render, expanded = false, reads = 0;
  ctx.slots.register = (opts, view) => { if (opts.key === 'bash') render = view; };
  t.mock.method(reactStub, 'useState', () => [expanded, fn => { expanded = fn(expanded); }]);
  loaded.factory(requireStub).apply(ctx);
  const props = {
    toolName: 'bash', t: key => key,
    block: {
      kind: 'result', callView: { card: 'terminal', description: 'test' },
      resultView: { card: 'terminal', exitCode: 0, get output() { reads++; return 'done'; } },
      get content() { assert.fail('redundant result serialization'); },
    },
  };
  const collapsed = render(props);
  assert.equal(collapsed.children[1], null);
  assert.equal(reads, 0);
  collapsed.children[0].props.onClick();
  assert.equal(render(props).children[1].children[0].props.output, 'done');
  assert.equal(reads, 1);
  for (const dispose of effects) dispose?.();
});

test('DSH 0.4 Bash rows use the live native view with display-only remote paths', t => {
  rows = [];
  const { ctx, effects } = makeCtx();
  const entries = [];
  ctx.slots.entries = name => {
    assert.equal(name, 'tool.call.toolview');
    return entries;
  };
  ctx.slots.register = ({ key, priority, locale }, component) => {
    if (key === 'bash') entries.push({ options: { key, priority }, locale, component });
  };
  loaded.factory(requireStub).apply(ctx);
  t.after(() => { for (const dispose of effects) dispose?.(); });
  const [{ component: render, options }] = entries;
  assert.equal(options.priority, -1);
  // SlotCore.entries includes shadowed views. The built-in view can load later.
  const native = { options: { key: 'bash' }, locale: 'conversation', component: function BashRow() {} };
  entries.push(
    { ...native, options: { key: 'read' }, component: () => {} },
    { ...native, options: { key: 'bash', priority: 1 }, component: () => {} },
    native,
  );
  const cwd = '/fixture/remote/sample/' + Buffer.from('/srv/工程').toString('base64url');
  const state = Object.freeze({ byId: { fake: Object.freeze({ cwd }) } });
  const block = Object.freeze({
    kind: 'result',
    args: { text: () => undefined },
    call: { name: 'bash', argsRaw: JSON.stringify({ command: 'pwd', description: 'sample' }) },
    content: [{ type: 'text', text: 'result\n[exit code: 7]' }],
    meta: Object.freeze({ cwd: cwd + '/child', extra: 47 }),
  });
  const props = Object.freeze({
    block, toolName: 'bash', sessionId: 'fake', t: key => key,
    useSessions: selector => selector(state),
    useDisclosure: () => ({ expanded: true, toggle() {} }),
  });
  const rendered = render(props);
  assert.equal(rendered.type, native.component);
  assert.equal(rendered.props.useDisclosure, props.useDisclosure);
  assert.equal(rendered.props.useSessions(list => list.byId.fake.cwd), '/srv/工程');
  assert.equal(rendered.props.block.meta.cwd, '/srv/工程/child');
  assert.equal(rendered.props.block.meta.extra, 47);
  for (const key of ['args', 'call', 'content']) assert.equal(rendered.props.block[key], block[key]);
  assert.equal(props.block.meta.cwd, cwd + '/child');
  assert.equal(props.useSessions(list => list.byId.fake.cwd), cwd);

  entries.pop();
  const replacement = { ...native, component: function ReloadedBashRow() {} };
  entries.push(replacement);
  const localBlock = { ...block, meta: { cwd: '/local/folder' } };
  const local = render({ ...props, block: localBlock });
  assert.equal(local.type, replacement.component);
  assert.equal(local.props.block, localBlock);

  // Older hosts also expose slot entries, but supply callView/resultView.
  const legacy = render({
    ...props, useDisclosure: undefined,
    block: {
      kind: 'result', callView: { card: 'terminal', description: 'test' },
      resultView: { card: 'terminal', cwd, output: 'done', exitCode: 0 },
    },
  });
  t.mock.method(reactStub, 'useState', () => [true, () => {}]);
  const terminal = legacy.type(legacy.props).children[1].children[0];
  assert.equal(terminal.props.output, 'done');
  assert.equal(terminal.props.cwd, '/srv/工程');
});

test('local chat never scans SSH config or probes hosts, and streamed tokens do not repaint the sidebar', async t => {
  rows = [fakeRow('local')];
  let scans = 0;
  let mutations;
  t.mock.method(document, 'querySelectorAll', () => { scans++; return rows; });
  t.mock.method(globalThis, 'MutationObserver', class {
    constructor(cb) { mutations = cb; }
    observe() {}
    disconnect() {}
  });
  const calls = [];
  const { ctx, effects } = makeCtx(new Proxy({}, {
    get: (_, name) => async () => { calls.push(name); return { ok: true, value: { states: [] } }; },
  }));
  loaded.factory(requireStub).apply(ctx);
  await tick();
  const before = scans;
  const unrelated = { type: 'childList', target: { closest: () => null },
    addedNodes: [{ nodeType: 3 }, { nodeType: 1, matches: () => false }], removedNodes: [] };
  for (let i = 0; i < 300; i++) mutations([unrelated]);
  await intervals.at(-1)();
  await tick();
  assert.equal(scans, before);
  assert.deepEqual(calls, ['workspaceIdentities']);
  for (const dispose of effects) dispose?.();
});

test('sidebar handles recycled rows, hidden windows, stale RPCs and disposal', async t => {
  let mutations;
  let visibility;
  let finish;
  let calls = 0;
  let probes = 0;
  rows = [fakeRow('first', { title: true })];
  t.mock.method(globalThis, 'MutationObserver', class {
    constructor(cb) { mutations = cb; }
    observe() {}
    disconnect() {}
  });
  document.addEventListener = (_, fn) => { visibility = fn; };
  t.after(() => { delete document.addEventListener; delete document.hidden; });
  const state = id => ({ workspaceId: id, hostId: 'sample', hostName: id, status: 'online' });
  const reply = id => ({ ok: true, value: { states: [state(id)] } });
  const { ctx, effects } = makeCtx({
    workspaceIdentities: async () => ++calls === 1 ? new Promise(r => { finish = r; }) : reply('second'),
    workspacePresence: async () => { probes++; return reply('second'); },
  });
  loaded.factory(requireStub).apply(ctx);
  await tick();
  const row = rows[0];
  row.matches = () => row.getAttribute('data-row-key').startsWith('workspace:');
  row.setAttribute('data-row-key', 'workspace:second');
  mutations([{ type: 'attributes', target: row, oldValue: 'workspace:first' }]);
  await tick();
  finish(reply('first'));
  await tick();
  assert.equal(row.titleNode.getAttribute('data-ssh-host'), 'second');
  assert.equal(probes, 1);
  await intervals.at(-1)();
  assert.deepEqual([calls, probes], [2, 2]);
  document.hidden = true;
  visibility();
  await intervals.at(-1)();
  assert.deepEqual([calls, probes], [2, 2]);
  document.hidden = false;
  visibility();
  await tick();
  assert.deepEqual([calls, probes], [3, 3]);
  row.setAttribute('data-row-key', 'session:second');
  rows = [];
  mutations([{ type: 'attributes', target: row, oldValue: 'workspace:second' }]);
  assert.equal(row.hasAttribute('data-ssh-remote'), false);
  for (const dispose of effects) dispose?.();
  await intervals.at(-1)();
  await tick();
  assert.deepEqual([calls, probes], [3, 3]);
});

test('settings mounted before the gateway scans once, after saved hosts arrive', async () => {
  rows = [];
  const calls = [];
  const { ctx } = makeCtx();
  let ready, slot;
  ctx.inject = (_, fn) => { ready = fn; };
  ctx.slots.register = opts => { if (opts.name === 'settings.section') slot = opts.inject(); };
  loaded.factory(requireStub).apply(ctx);
  slot.load();
  ready({ remote: { ssh: {
    listHosts: async () => { calls.push('hosts'); return { ok: true, value: { hosts: { h: { name: 'saved' } } } }; },
    scanSshConfig: async () => {
      calls.push('scan');
      return { ok: true, value: { hosts: [{ alias: 'saved', host: 'saved.invalid' }, { alias: 'new', host: 'new.invalid' }] } };
    },
  } } });
  await Promise.all([slot.load(), slot.load()]);
  assert.deepEqual(calls, ['hosts', 'scan']);
  assert.deepEqual(slot.hooks.sshHosts.getSnapshot().detected.map(h => h.alias), ['new']);
  await slot.load();
  assert.deepEqual(calls, ['hosts', 'scan', 'hosts']);
});

test('directory window covers both ends, overscroll and every visible row', () => {
  let fixture;
  new Function('window', code.replace('return { apply: apply, inject: inject };', 'return { directoryRange };'))(
    { __ModuleLoader__: { load: mod => { fixture = mod; } } });
  const { directoryRange } = fixture.factory(requireStub);
  for (const n of [0, 1, 31, 32, 33, 100_000]) {
    for (const top of [-4, 0, 1, 100, 100_001, n * 32 - 240, n * 32]) {
      const { first, end } = directoryRange(n, top);
      assert.ok(first >= 0 && end <= n && end - first === Math.min(n, 32));
      assert.ok(first <= Math.max(0, Math.floor(top / 32)));
      assert.ok(end >= Math.min(n, Math.ceil((top + 240) / 32)));
    }
  }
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
      current: '1.5.0', latest: '1.5.0', updateAvailable: false, url: 'https://example.invalid/'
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
  const review = { current: '1.4.14', latest: '1.5.0', tag: 'v1.5.0', url: 'https://github.com/',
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
