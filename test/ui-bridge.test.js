// dsh-ssh-toolkit — UI bridge helpers (remote Files sidebar + terminal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { installUiBridge, remoteTarget, entryType, versionOf, pageOf, sshTerminalArgv, shellQuote, uniqueUploadName, remoteTextWindow, jumpChain, installTerminalLabels } from '../src/compat/ui-bridge.js';
import { defaultIdentity, expandProxyCommand } from '../src/ssh/pool.js';
import { promises as fsp } from 'node:fs';
import { mapRemoteToLocal, encodeRemotePath } from '../src/workspace/router.js';

const ROOT = path.join(os.tmpdir(), 'dsh-ui-bridge-root');
process.env.DSH_SSH_REMOTE_ROOT = ROOT;

test('remoteTarget maps a workspace-relative and an absolute path to the remote host', () => {
  const root = mapRemoteToLocal('host-1', '/srv/app');
  const rel = remoteTarget(root, 'src/index.js');
  assert.equal(rel.hostId, 'host-1');
  assert.equal(rel.remotePath, '/srv/app/src/index.js');
  assert.equal(rel.relativePath, 'src/index.js');
  const abs = remoteTarget(root, path.join(root, 'src', 'index.js'));
  assert.equal(abs.remotePath, '/srv/app/src/index.js');
  const self = remoteTarget(root, root);
  assert.equal(self.remotePath, '/srv/app');
  assert.equal(self.relativePath, '');
});

test('remoteTarget returns null for local workspaces and paths outside the workspace', () => {
  assert.equal(remoteTarget('/Users/me/project', 'a.txt'), null);
  const root = mapRemoteToLocal('host-1', '/srv/app');
  assert.equal(remoteTarget(root, ROOT + '/other'), null);
  assert.equal(remoteTarget(root, '/etc/passwd'), null);
});

test('remoteTarget ignores malformed placeholder roots', () => {
  assert.equal(remoteTarget(path.join(ROOT, 'host-1', 'not-base64!'), 'a'), null);
  assert.equal(remoteTarget(path.join(ROOT, '..', 'x', encodeRemotePath('/srv')), 'a'), null);
});

test('entryType maps SFTP types to the Files vocabulary', () => {
  assert.equal(entryType('dir'), 'directory');
  assert.equal(entryType('link'), 'symlink');
  assert.equal(entryType('file'), 'file');
  assert.equal(entryType('other'), 'other');
  assert.equal(entryType(undefined), 'other');
});

test('versionOf is stable for one stat and changes with size', () => {
  assert.equal(versionOf({ mtime: 10, size: 2 }), 'sftp:10:2');
  assert.notEqual(versionOf({ mtime: 10, size: 2 }), versionOf({ mtime: 10, size: 3 }));
});

test('pageOf slices lines with offset/limit and eof', () => {
  const text = 'a\nb\nc\nd';
  assert.deepEqual(pageOf(text, 1, 2, 1024), { text: 'a\nb', lines: 2, eof: false });
  assert.deepEqual(pageOf(text, 3, 10, 1024), { text: 'c\nd', lines: 2, eof: true });
  assert.deepEqual(pageOf(text, 2, 1, 1024), { text: 'b', lines: 1, eof: false });
  assert.throws(() => pageOf('x'.repeat(100), 1, 1, 10), /byte cap/);
});

test('sshTerminalArgv carries port, key and the remote cwd command', () => {
  const argv = sshTerminalArgv(
    { host: 'example.internal', port: 2222, user: 'dev', auth: { type: 'key', privateKeyPath: '/keys/id' } },
    '/srv/app dir',
  );
  assert.equal(argv[0], 'ssh');
  assert.ok(argv.includes('-tt'));
  assert.deepEqual(argv.slice(argv.indexOf('-p'), argv.indexOf('-p') + 2), ['-p', '2222']);
  assert.deepEqual(argv.slice(argv.indexOf('-i'), argv.indexOf('-i') + 2), ['-i', '/keys/id']);
  assert.ok(argv.includes('dev@example.internal'));
  assert.equal(argv.at(-1), "cd -- '/srv/app dir' || exit 1; if command -v bash >/dev/null; then exec bash -l; else exec sh -l; fi");
});

test('shellQuote escapes single quotes', () => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test('uniqueUploadName keeps names safe and avoids collisions', () => {
  assert.equal(uniqueUploadName('report.pdf', new Set()), 'report.pdf');
  assert.equal(uniqueUploadName('report.pdf', new Set(['report.pdf'])), 'report (1).pdf');
  assert.equal(uniqueUploadName('report.pdf', new Set(['report.pdf', 'report (1).pdf'])), 'report (2).pdf');
  assert.equal(uniqueUploadName('../../etc/passwd', new Set()), 'passwd');
  assert.equal(uniqueUploadName('', new Set()), 'upload');
});

test('remoteTextWindow parses an awk window and total count', async () => {
  const calls = [];
  const conn = { exec: async (cmd, opts) => { calls.push({ cmd, opts }); return { code: 0, stdout: 'b\nc\n', stderr: '4' }; } };
  const page = await remoteTextWindow(conn, '/srv/a b.log', 2, 2, 1024);
  assert.deepEqual(page, { text: 'b\nc', lines: 2, eof: false });
  assert.ok(calls[0].cmd.includes("'/srv/a b.log'"));
  assert.ok(calls[0].cmd.includes('-v s=2'));
});

test('remoteTextWindow reports eof and handles a failed command', async () => {
  const ok = { exec: async () => ({ code: 0, stdout: 'x\n', stderr: '1' }) };
  assert.deepEqual(await remoteTextWindow(ok, '/f', 1, 5, 1024), { text: 'x', lines: 1, eof: true });
  const missing = { exec: async () => ({ code: 127, stdout: '', stderr: 'awk: not found' }) };
  assert.equal(await remoteTextWindow(missing, '/f', 1, 5, 1024), null);
});

test('defaultIdentity prefers ed25519, then ecdsa, then rsa', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-identity-'));
  try {
    await fsp.mkdir(path.join(home, '.ssh'), { recursive: true });
    assert.equal(await defaultIdentity(home), undefined);
    await fsp.writeFile(path.join(home, '.ssh', 'id_rsa'), 'x');
    assert.equal(await defaultIdentity(home), path.join(home, '.ssh', 'id_rsa'));
    await fsp.writeFile(path.join(home, '.ssh', 'id_ed25519'), 'x');
    assert.equal(await defaultIdentity(home), path.join(home, '.ssh', 'id_ed25519'));
  } finally {
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test('jumpChain orders hops from the client and rejects invalid routes', () => {
  const hosts = {
    a: { id: 'a', proxyJump: 'b' },
    b: { id: 'b', proxyJump: 'c' },
    c: { id: 'c', proxyJump: 'a' },
  };
  assert.throws(() => jumpChain(id => hosts[id], hosts.a), /cycle/);
  delete hosts.c.proxyJump;
  assert.deepEqual(jumpChain(id => hosts[id], hosts.a).map(h => h.id), ['c', 'b']);
  assert.throws(() => jumpChain(() => undefined, hosts.a), /not configured/);
  assert.deepEqual(jumpChain((id) => hosts[id], { id: 'solo' }), []);
});

test('sshTerminalArgv adds a -J chain before the target', () => {
  const argv = sshTerminalArgv(
    { host: 'target', port: 22, user: 'dev', auth: { type: 'key' } },
    '/srv/app',
    [{ host: 'jump1', port: 2222, user: 'ops' }, { host: 'jump2', port: 22, user: 'ops' }],
  );
  assert.deepEqual(argv.slice(argv.indexOf('-J'), argv.indexOf('-J') + 2), ['-J', 'ops@jump1:2222,ops@jump2']);
  assert.ok(argv.includes('dev@target'));
});

test('expandProxyCommand substitutes %h/%p/%r and leaves %% alone', () => {
  assert.equal(expandProxyCommand('ssh -W %h:%p %r', { host: 'h', port: 2222, user: 'u' }), 'ssh -W h:2222 u');
  assert.equal(expandProxyCommand('echo 100%%', { host: 'h', port: 22, user: 'u' }), 'echo 100%');
});

test('sshTerminalArgv passes ProxyCommand through when there is no jump chain', () => {
  const argv = sshTerminalArgv(
    { host: 'target', port: 22, user: 'dev', auth: { type: 'key' }, proxyCommand: 'ssh -W %h:%p bastion' },
    '/srv/app',
  );
  assert.deepEqual(argv.slice(argv.indexOf('-o'), argv.indexOf('-o') + 2), ['-o', 'ProxyCommand=ssh -W %h:%p bastion']);
  assert.equal(argv.includes('-J'), false);
});


test('installTerminalLabels forwards every spawn argument (DSH 0.2.2 signature)', async () => {
  const root = mapRemoteToLocal('host-1', '/srv/app');
  const calls = [];
  const controller = {
    async spawn(...args) { calls.push(args); return { info: {} }; },
    environment() { return { cwd: '/local' }; },
  };
  const pool = {
    getHost(id) { return id === 'host-1' ? { id, name: 'box', host: 'example.com' } : undefined; },
  };
  installTerminalLabels(controller, pool);
  const agent = { session: { header: { cwd: root } } };
  const owner = { id: 'owner' };
  const prepare = () => {};
  const signal = new AbortController().signal;
  const terminal = await controller.spawn(agent, owner, 'terminal-1', prepare, signal);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [agent, owner, 'terminal-1', prepare, signal]);
  assert.equal(terminal.info.title, 'box');
  assert.equal(terminal.info.cwd, '/srv/app');
});

test('Files forwards the exact byte window for a file larger than the whole-file cap', async () => {
  const service = { list() {}, stat() {}, read() {}, readBytes() {}, changes() {}, relativePath() {} };
  const calls = [];
  const fs = {
    stat: async () => ({ type: 'file', size: 100 * 1024 * 1024 }),
    readBytes: async (p, opts) => { calls.push([p, opts]); return Buffer.from('DATA'); },
  };
  const pool = { getHost: () => ({}), acquire: async () => ({ fs: async () => fs }), release() {} };
  installUiBridge({ inject: ([key], setup) => {
    if (key === 'workspaceFiles') setup({ workspaceFiles: service, sshPool: pool });
  } });
  const scope = { workspaceRoot: mapRemoteToLocal('h', '/project') };
  const range = { offset: 1200, length: 4 };
  const result = await service.readBytes(scope, 'sample.pdf', { range });
  assert.equal(result.data.toString(), 'DATA');
  assert.equal(result.eof, false);
  assert.deepEqual(calls, [['/project/sample.pdf', { ...range, sizeHint: 100 * 1024 * 1024, signal: undefined }]]);
  await assert.rejects(service.readBytes(scope, 'sample.pdf'), /too-large/);
});

test('page selection matches split semantics including empty, trailing and out-of-range lines', () => {
  for (const text of ['', '\n', 'a\nb\n', 'a\r\nb\r\n', '中文\n\n结束', 'single']) {
    for (const offset of [1, 2, 3, 4, 5]) {
      for (const limit of [1, 2, 20]) {
        const lines = text.split('\n');
        const part = lines.slice(offset - 1, offset - 1 + limit);
        assert.deepEqual(pageOf(text, offset, limit, 1000), {
          text: part.join('\n'), lines: part.length, eof: offset - 1 + part.length >= lines.length,
        });
      }
    }
  }
  assert.throws(() => pageOf('中文', 1, 1, 5), /byte cap/);
});

test('sidebar awk stops after one lookahead line and tools preserve exact totals', async t => {
  const { execFileSync } = await import('node:child_process');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-page-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "q'uote.log");
  const commands = [];
  const conn = { async exec(cmd) {
    commands.push(cmd);
    const stderr = path.join(dir, 'stderr');
    const stdout = execFileSync('/bin/sh', ['-c', '(' + cmd + ') 2>' + shellQuote(stderr)], { encoding: 'utf8' });
    return { code: 0, stdout, stderr: await fsp.readFile(stderr, 'utf8') };
  } };
  for (const ending of ['', '\n']) {
    await fsp.writeFile(file, 'first\n\n中文\nlast' + ending);
    assert.deepEqual(await remoteTextWindow(conn, file, 2, 2, 128), { text: '\n中文', lines: 2, eof: false });
    assert.match(commands.at(-1), /NR>e \{exit\}/);
    assert.deepEqual(await remoteTextWindow(conn, file, 1, 2, 128, { includeTotal: true }),
      { text: 'first\n', lines: 2, eof: false, total: 4 });
    assert.deepEqual(await remoteTextWindow(conn, file, 9, 2, 128), { text: '', lines: 0, eof: true });
    assert.deepEqual(await remoteTextWindow(conn, file, 4, 3, 128), { text: 'last', lines: 1, eof: true });
    const text = '0123456789abcdef\n'.repeat(70000) + '尾行' + ending;
    await fsp.writeFile(file, text);
    const sizeHint = Buffer.byteLength(text);
    const exact = { includeTotal: true, sizeHint };
    assert.deepEqual(await remoteTextWindow(conn, file, 70001, 1, 128, exact),
      { text: '尾行', total: 70001, lines: 1, eof: true });
    assert.match(commands.at(-1), /sed -n/);
    assert.equal((await remoteTextWindow(conn, file, 2, 2, 128, exact)).total, 70001);
    assert.match(commands.at(-1), /wc -lc/);
    const count = commands.length;
    const stale = await remoteTextWindow(conn, file, 2, 2, 128, { includeTotal: true, sizeHint: sizeHint + 10 });
    assert.equal(stale.total, 70001);
    assert.equal(commands.length, count + 2, 'size mismatch retries with a single pass');
  }
  await fsp.writeFile(file, '');
  assert.deepEqual(await remoteTextWindow(conn, file, 1, 1, 128, { includeTotal: true }),
    { text: '', lines: 0, eof: true, total: 0 });
});
