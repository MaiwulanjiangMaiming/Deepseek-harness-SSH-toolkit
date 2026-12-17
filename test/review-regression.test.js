import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { SshConn, SshPool, SftpWrapper, parseKnownHosts, verifyHostKey, buildRemoteCommand } from '../src/ssh/pool.js';
import { SshRemoteService } from '../src/remote/service.js';
import { Context } from '@deepseek-ai/cordis';
import { mapRemoteToLocal } from '../src/workspace/router.js';
import { registerRoutedTools } from '../tools/index.js';
import { jumpChain, sshTerminalArgv, writeRemoteUpload } from '../src/compat/ui-bridge.js';
import { parseSshConfig } from '../src/hosts/config-scan.js';

const requireFromProject = createRequire(import.meta.url);
const host = { id: 'a', host: 'a.invalid', user: 'demo', port: 22, name: 'A', auth: { type: 'key' } };

test('SFTP 无法提交新版本时，应保留原文件', async () => {
  const target = '/example/run.sh';
  const files = new Map([[target, 'original']]);
  const refuse = (src, dst, cb) => cb(Object.assign(new Error('rename failed'), { code: 4 }));
  const sftp = {
    stat(p, cb) { cb(null, { mode: 0o600, isDirectory: () => false, isFile: () => true }); },
    chmod(p, mode, cb) { cb(null); },
    writeFile(p, data, ...rest) { files.set(p, data); rest.at(-1)(null); },
    rename: refuse,
    ext_openssh_rename: refuse,
    unlink(p, cb) { files.delete(p); cb(null); },
  };
  const fs = new SftpWrapper({ hostId: 'a' }, sftp);
  await assert.rejects(fs.writeFileAtomic(target, Buffer.from('replacement')), e => e.stage === 'sftp-rename');
  assert.equal(files.size, 1);
  assert.equal(files.get(target), 'original');
});

// 将项目安装的 ssh2 1.17 的 SFTP 协议层接到本机 OpenSSH 子进程。
// 仅使用临时文件，不打开 SSH 监听端口，不依赖密钥和登录账号。
const executable = ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server',
  '/usr/libexec/openssh/sftp-server'].find(p => existsSync(p));
test('OpenSSH 覆盖保存应保留 0755 和 0600 权限', {
  skip: executable ? false : '本机缺少 OpenSSH sftp-server', timeout: 12000,
}, async () => {
  const { SFTP } = requireFromProject('ssh2/lib/protocol/SFTP.js');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-review-'));
  const proc = spawn(executable, ['-u', '022'], { cwd: dir, timeout: 8000 });
  const closed = once(proc, 'close');
  try {
    const sftp = new SFTP({ _protocol: {
      _remoteIdentRaw: 'SSH-2.0-OpenSSH_9.9',
      channelData: (_, buf) => proc.stdin.write(buf),
      channelClose: () => proc.stdin.end(),
    } }, { type: 'session', incoming: {}, outgoing: { id: 0, state: 'open', window: 1 << 26, packetSize: 32768 } });
    proc.stdout.on('data', chunk => sftp.push(chunk));
    proc.stderr.resume();
    const ready = once(sftp, 'ready');
    sftp._init();
    await Promise.race([ready, closed.then(() => { throw new Error('sftp-server 提前退出'); })]);
    const fs = new SftpWrapper({ hostId: 'test' }, sftp);
    const modes = [];
    for (const mode of [0o755, 0o600]) {
      const p = join(dir, 'file-' + mode);
      await writeFile(p, 'before');
      await chmod(p, mode);
      await fs.writeFileAtomic(p, Buffer.from('after'));
      assert.equal(await readFile(p, 'utf8'), 'after');
      modes.push(((await stat(p)).mode & 0o777).toString(8));
    }
    assert.deepEqual(modes, ['755', '600']);
  } finally {
    proc.stdin.end();
    await closed.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

function fakePool(t) {
  const dial = t.mock.method(SshConn.prototype, '_connectInner', async function () { return this; });
  const pool = new SshPool({ maxConnections: 4, capacityWaitMs: 40 });
  t.after(() => pool.dispose());
  return { pool, dial };
}

test('同一主机 ID 换地址后，下一次操作应使用新地址', async t => {
  const { pool } = fakePool(t);
  const table = new Map();
  table.put = async (id, row) => table.set(id, row);
  const ctx = new Context();
  t.after(() => ctx.dispose?.());
  const svc = new SshRemoteService(ctx, pool);
  svc.setHostsTable(table);
  svc.setStoredResolver(id => table.get(id));
  await svc.saveHost(host.id, host, 0);
  const first = await svc._acquireStored(host.id);
  pool.release(first);
  await svc.saveHost(host.id, { host: 'b.invalid', port: 2200 }, 0);
  const next = await svc._acquireStored(host.id);
  pool.release(next);
  assert.deepEqual([next.cfg.host, next.cfg.port], ['b.invalid', 2200]);
});

test('三个并发首连请求应共用一次握手', async t => {
  const { pool, dial } = fakePool(t);
  const results = await Promise.all([pool.acquire(host), pool.acquire(host), pool.acquire(host)]);
  for (const c of results) pool.release(c);
  assert.equal(dial.mock.callCount(), 1);
  assert.equal(new Set(results).size, 1);
});

test('主机密钥已撤销时，即使同时存在普通记录也应拒绝', () => {
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 1)]);
  const record = host.host + ' ssh-ed25519 ' + blob.toString('base64');
  const entries = parseKnownHosts([record, '@revoked ' + record].join('\n'));
  assert.throws(() => verifyHostKey(host.host, 22, blob, entries), e => e.stage !== 'host-key-unknown');
});

test('前台命令指定 workdir 时应进入该子目录', async () => {
  let bash;
  let actual;
  const pool = {
    getHost: () => host,
    release() {},
    acquire: async () => ({
      async exec(cmd, opts) {
        actual = opts.cwd;
        return { code: 0, stdout: '', stderr: '' };
      },
    }),
  };
  const ctx = {
    tools: { register(def) { bash = def; } },
    get: key => key === 'sshPool' ? pool : undefined,
  };
  registerRoutedTools(ctx, ['bash'], { remoteRouting: true });
  const cwd = mapRemoteToLocal(host.id, '/project');
  await bash.execute({ command: 'pwd', workdir: 'src', description: 'Show current directory' },
    { agent: { session: { header: { cwd } } }, signal: new AbortController().signal });
  assert.equal(actual, '/project/src');
});

test('进入工作目录失败后，整段前台命令都应停止', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-review-cwd-'));
  try {
    const full = buildRemoteCommand('pwd; printf SECOND', join(dir, 'missing'));
    const r = spawnSync('/bin/sh', ['-c', full], { cwd: dir, encoding: 'utf8', timeout: 2000 });
    assert.ifError(r.error);
    assert.equal(r.stdout, '');
    assert.notEqual(r.status, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('SSH 导入只对匹配的别名应用 Host prod-*', () => {
  const parsed = parseSshConfig(['Host prod-*', '  User ops', '  ProxyJump bastion',
    'Host dev', '  User demo', 'Host prod-a', '  HostName prod-a.invalid'].join('\n'));
  assert.equal(parsed.find(h => h.alias === 'dev').proxyJump, '');
  assert.equal(parsed.find(h => h.alias === 'prod-a').proxyJump, 'bastion');
});

test('终端多跳应从本机可达的第一跳开始', () => {
  const inner = { ...host, id: 'inner', host: 'inner.invalid', proxyJump: 'outer' };
  const outer = { ...host, id: 'outer', host: 'outer.invalid' };
  const target = { ...host, proxyJump: 'inner' };
  const chain = jumpChain(id => ({ inner, outer })[id], target);
  const args = sshTerminalArgv(target, '/project', chain);
  assert.equal(args[args.indexOf('-J') + 1], 'demo@outer.invalid,demo@inner.invalid');
});

test('两份同名上传并发到达时应保留两份内容', async () => {
  const files = new Map();
  const fs = {
    listDir: async () => Array.from(files.keys(), path => ({ name: path.split('/').at(-1) })),
    writeFileAtomic: async (path, data) => files.set(path, data.toString()),
  };
  const pool = {
    getHost: () => host, acquire: async () => ({ fs: async () => fs }), release() {},
  };
  const saved = await Promise.all(['one', 'two'].map(contents =>
    writeRemoteUpload(pool, host.id, '/project', 'report.txt', Buffer.from(contents))));
  assert.equal(new Set(saved).size, 2);
  assert.deepEqual([...files.values()].sort(), ['one', 'two']);
});


test('并发申请不同主机时不突破连接上限，释放后唤醒等待者', async t => {
  const { pool } = fakePool(t);
  pool.maxConnections = 1;
  const first = pool.acquire(host);
  const next = pool.acquire({ ...host, id: 'b', host: 'b.invalid' });
  const conn = await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.conns.size, 1);
  assert.equal(pool.waiters.length, 1);
  pool.release(conn);
  const result = await next;
  assert.equal(result.id, 'b');
  assert.equal(pool.conns.size, 1);
  pool.release(result);
});

test('跳板更新时停止复用下游连接，已经开始的操作完成后再关闭', async t => {
  const { pool } = fakePool(t);
  pool.getHost = id => id === 'a' ? host : undefined;
  const cfg = { ...host, id: 'b', host: 'b.invalid', proxyJump: 'a' };
  const first = await pool.acquire(cfg);
  const oldJump = first.options.sock.jump;
  await pool.invalidate('a');
  const next = await pool.acquire(cfg);
  assert.notEqual(first, next);
  assert.notEqual(oldJump, next.options.sock.jump);
  assert.ok(pool.retired.has(first));
  await pool.release(first);
  assert.equal(pool.retired.size, 0);
  pool.release(next);
});

test('已撤销的临时信任票据不能用于不同的主机，跳板确认记录指向实际握手对象', async t => {
  const service = new SshRemoteService(new Context(), {
    testConnection: async () => ({ ok: false, stage: 'host-key-unknown', hostId: 'a',
      host: host.host, port: 22, rawKeyBase64: 'YWJj', fingerprint: 'sample' }),
  });
  service.setStoredResolver(id => id === host.id ? host : undefined);
  const offer = await service.testConnection({ cfg: { ...host, id: 'target', host: 'target.invalid', proxyJump: 'a' } });
  assert.equal(service.pendingTrust.get(offer.trustId).host, host.host);
  await service._hostChanged(host.id);
  await assert.rejects(service.trustHostKey(offer.trustId, 'YWJj', 'sample'), /expired/);
});

test('后台任务和前台使用相同的 workdir，并在结束后归还连接', async () => {
  let bash, hooks, released = 0;
  const commands = [];
  const conn = {
    async exec(command) { commands.push(command); return { code: 0, stdout: '' }; },
  };
  const services = {
    sshPool: { getHost: () => host, acquire: async () => conn, release(c) { assert.equal(c, conn); released++; } },
    jobs: { start(spec) { hooks = spec.run(); return 'bash-test'; } },
  };
  registerRoutedTools({ tools: { register(def) { bash = def; } }, get: k => services[k] },
    ['bash'], { remoteRouting: true });
  const cwd = mapRemoteToLocal(host.id, '/project');
  await bash.execute({ command: 'pwd', workdir: 'sub dir', description: 'test', run_in_background: true },
    { agent: { session: { header: { cwd } } } });
  await assert.rejects(hooks.done, /pid/);
  assert.match(commands[1], /\/project\/sub dir/);
  assert.equal(released, 1);
});
