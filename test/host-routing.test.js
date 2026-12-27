// DSH 0.4 compatibility. All registry, file, and SSH calls stay in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { installPlaceholderCleanup, installToolRoutingHook } from '../index.js';
import { currentWorkspace, workspacePath } from '../src/workspace/current.js';
import { mapRemoteToLocal } from '../src/workspace/router.js';
import { startRemoteBackground } from '../tools/bash.js';
import { ROUTED_TOOL_NAMES } from '../tools/index.js';

const placeholder = mapRemoteToLocal('example', '/work');
const native = { id: 'native', cwd: '/native' };
const inputs = {
  read: { file_path: 'a' },
  write: { file_path: 'a', content: 'A' },
  edit: { file_path: 'a', old_string: 'A', new_string: 'B' },
  read_image: { file_path: 'a.png' },
  glob: { pattern: '*' },
  grep: { pattern: 'text' },
  bash: { command: 'pwd', description: 'Print the current directory' },
  apply_patch: { input: 'patch' },
};

function routedSession({ cwd = placeholder, header = '/original', host } = {}) {
  const state = { cwd, host };
  const registered = new Map();
  const calls = [];
  const agents = [];
  const official = new Map(Object.keys(inputs).map(name => [name, {
    name, host: 'bound', parameters: {},
    output: { schema: name === 'bash' ? { oneOf: [{ properties: { cwd: { type: 'string' } } }] } : {} },
    execute(args, exec) { calls.push({ name, args, exec }); return name; },
  }]));
  const ctx = {
    tools: {
      get(name, scope) {
        agents.push(scope);
        return registered.get(name) ?? official.get(name);
      },
      register(def) { registered.set(def.name, def); },
    },
    get(name) {
      if (name === 'workingDirectory') return {
        get: () => state.cwd,
        host: () => state.host,
      };
      if (name === 'sshPool') return {
        getHost: () => ({}),
        acquire: async cfg => ({
          async exec(_cmd, options) {
            calls.push({ hostId: cfg.id, cwd: options.cwd });
            return { code: 0, stdout: options.cwd, stderr: '' };
          },
        }),
        release() {},
      };
    },
  };
  const agent = { id: 'session', session: { header: { cwd: header } }, ctx };
  installToolRoutingHook({ on() {}, effect() {} }).handler({ agent });
  return { state, agent, registered, calls, official, agents };
}

test('session header is a legacy fallback only, native and local workspaces keep official tools', () => {
  assert.deepEqual(currentWorkspace({ session: { header: { cwd: placeholder } } }), { cwd: placeholder, host: undefined });
  assert.equal(routedSession({ header: placeholder, cwd: '/now-local' }).registered.size, 0);
  const { agent, registered } = routedSession({ header: placeholder, host: native });
  assert.equal(registered.size, 0);
  assert.deepEqual(currentWorkspace(agent), { cwd: placeholder, host: native });
  agent.ctx.get = () => { throw new Error('unavailable'); };
  assert.throws(() => currentWorkspace(agent), /unavailable/);
});

test('run_code bindings use scoped registrations without enabling hidden tools in a native preset', async () => {
  for (const programRoot of [true, false]) {
    const registered = new Map();
    const tools = {
      get(name) { if (programRoot && name === 'run_code') return { name }; },
      getRegistration(name) { if (name === 'apply_patch' || name === 'write') return { name }; },
      register(def) { registered.set(def.name, def); },
    };
    const agent = { session: { header: { cwd: placeholder } }, ctx: { tools } };
    installToolRoutingHook({ on() {}, effect() {} }).handler({ agent });
    assert.equal(registered.has('write'), programRoot);
    assert.equal(registered.has('apply_patch'), programRoot);
    if (programRoot) await assert.rejects(registered.get('apply_patch').execute(inputs.apply_patch, { agent }), /edit or write/);
  }
});

test('SSH routing follows live workspace changes and uses the DSH 0.4 bash output contract', async () => {
  const { registered, agent, state, calls, official, agents } = routedSession();
  assert.deepEqual([...registered.keys()], [...ROUTED_TOOL_NAMES, 'apply_patch']);
  assert.ok(agents.every(scope => scope === agent));
  assert.equal(registered.get('bash').output, official.get('bash').output);
  assert.equal(registered.get('grep').output, official.get('grep').output);
  state.cwd = mapRemoteToLocal('second', '/latest');
  const value = await registered.get('bash').execute({ ...inputs.bash, workdir: 'src' }, { agent });
  assert.equal(value.cwd, '/latest/src');
  assert.deepEqual(calls, [{ hostId: 'second', cwd: '/latest/src' }]);
});

test('scoped tools delegate native and local calls to the captured definition with unchanged arguments', async () => {
  const { registered, calls, agent, state } = routedSession({ header: placeholder });
  for (const exec of [{ agent, host: native }, { agent }]) {
    if (!exec.host) state.cwd = '/local';
    for (const [name, args] of Object.entries(inputs)) {
      const def = registered.get(name);
      assert.equal(def.host, 'bound');
      assert.equal(await def.execute(args, exec), name);
      assert.equal(calls.at(-1).args, args);
      assert.equal(calls.at(-1).exec, exec);
    }
  }
  assert.equal(calls.length, Object.keys(inputs).length * 2);
});

test('SSH patch writes and missing execution targets never fall through to a local tool', async () => {
  const { registered, agent, state, calls } = routedSession({ header: placeholder });
  await assert.rejects(registered.get('apply_patch').execute(inputs.apply_patch, { agent }), /edit or write/);
  state.host = native;
  for (const [name, args] of Object.entries(inputs)) {
    await assert.rejects(registered.get(name).execute(args, { agent }), /not bound/);
  }
  state.host = undefined;
  state.cwd = undefined;
  await assert.rejects(registered.get('write').execute(inputs.write, { agent }), /working directory unavailable/);
  await assert.rejects(registered.get('write').execute(inputs.write, {}), /working directory unavailable/);
  assert.deepEqual(calls, []);
});

test('environment-based workspace cleanup skips stale, shared, and out-of-root paths', () => {
  let event;
  const removed = [];
  const registry = {
    list: () => [{ id: 'one', defaultEnvironmentId: 'env' }],
    environments: {
      mainDirectory(id) {
        if (id === 'env') return placeholder;
        if (id === 'local') return '/local';
        throw new Error('no environment');
      },
    },
  };
  assert.equal(workspacePath(registry, { path: '/old' }), '/old');
  assert.equal(workspacePath(registry, { defaultEnvironmentId: 'missing', path: placeholder }), undefined);
  const { byWorkspace, placeholderRoot } = installPlaceholderCleanup({
    inject(_names, run) { run({ workspaceRegistry: registry }); },
    on(_name, handler) { event = handler; },
    effect() {},
  }, { rm: p => removed.push(p) });
  const change = (key, value) => event({ domain: 'workspace', table: 'workspaces', operation: value ? 'put' : 'deleted', key, value });
  assert.equal(byWorkspace.get('one'), placeholder);
  change('two', { defaultEnvironmentId: 'env' });
  change('one');
  change('two', { defaultEnvironmentId: 'local' });
  change('two');
  change('three', { path: placeholderRoot + path.sep + '../outside' });
  change('three');
  assert.deepEqual(removed, []);
  change('four', { value: { defaultEnvironmentId: 'env' } });
  change('four');
  assert.deepEqual(removed, [placeholder]);
});

test('new jobs receive a session ID and UTF-8 output deltas, legacy job_output remains a synchronous cursor', async () => {
  for (const push of [true, false]) {
    const owner = { id: 'session' };
    const output = [];
    const data = Buffer.from('a猫b');
    let reads = 0;
    let released = 0;
    let hooks;
    const jobs = {
      ...(push ? { resolveOwner() {} } : {}),
      start(spec) {
        assert.equal(spec.owner, push ? owner.id : owner);
        hooks = spec.run(push ? { append: text => output.push(text) } : undefined);
        return 'bash-1';
      },
    };
    const conn = {
      async exec(cmd) {
        if (cmd.includes('mkdir -p')) return { code: 0, stdout: '' };
        if (cmd.includes('kill -0')) return { code: 0, stdout: 'DEAD\n5\n' };
        return { code: 0, stdout: '42' };
      },
      async fs() {
        return {
          async stat() { return { size: ++reads === 1 ? 2 : data.length }; },
          async readBytes(_path, { offset, length }) { return data.subarray(offset, offset + length); },
          async unlink() {},
        };
      },
    };
    const result = await startRemoteBackground({ get: () => jobs }, { agent: owner }, inputs.bash,
      { remoteCwd: '/work', hostId: 'example' }, async () => ({ pool: { release() { released++; } }, conn }));
    assert.equal(result.jobId, 'bash-1');
    const outcome = await hooks.done;
    assert.equal(outcome.detail, 'exit code: 5');
    assert.equal(released, 1);
    if (push) {
      assert.deepEqual(output, ['a', '猫b']);
      assert.equal(outcome.exitCode, 5);
    } else {
      assert.equal(hooks.readOutput(), 'a猫b');
    }
    assert.equal(hooks.readOutput(), '');
  }
});
