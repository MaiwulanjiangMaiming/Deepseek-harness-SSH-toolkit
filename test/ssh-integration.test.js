// Local-only tests. Shell operations use disposable files. The loopback SSH
// fixture serves fixed protocol probes and never executes client text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { Context } from '@deepseek-ai/cordis';
import { SshRemoteService } from '../src/remote/service.js';
import { SshPool, buildRemoteCommand } from '../src/ssh/pool.js';
import { ExecFs } from '../src/ssh/exec-fs.js';
import { createRemoteBashJobHooks } from '../src/jobs.js';

async function scratch(t) {
  const dir = await mkdtemp(join(os.tmpdir(), 'ssh-toolkit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function systemShell(dir) {
  const conn = {
    hostId: 'local',
    async exec(cmd) {
      const r = spawnSync('/bin/sh', ['-c', cmd], {
        cwd: dir, timeout: 4000, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },
      });
      if (r.error) throw r.error;
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    async fs() { return new ExecFs(conn); },
  };
  return conn;
}

test('exec fallback on system utilities: binary ranges, permission preservation, no-clobber, empty file and list', async t => {
  const dir = await scratch(t);
  const p = join(dir, "a b'c");
  const fs = new ExecFs(systemShell(dir), { writeChunkBytes: 3, readChunkBytes: 4 });
  const data = Buffer.from([0, 255, 1, 2, 3, 4, 5, 6, 7, 8]);
  await writeFile(p, 'old');
  await chmod(p, 0o750);
  await fs.writeFileAtomic(p, data);
  assert.equal((await stat(p)).mode & 0o777, 0o750);
  assert.deepEqual(await fs.readBytes(p, { offset: 1, length: 6 }), data.subarray(1, 7));
  await assert.rejects(fs.writeFileAtomic(p, 'no', { exclusive: true }), { code: 'EEXIST' });
  assert.deepEqual(await readFile(p), data);
  await fs.writeFileAtomic(join(dir, 'empty'), '', { exclusive: true });
  assert.equal((await stat(join(dir, 'empty'))).mode & 0o777, 0o600);
  assert.deepEqual((await fs.listDir(dir)).map(e => [e.name, e.type]).sort(), [["a b'c", 'file'], ['empty', 'file']]);
  assert.equal((await readdir(dir)).length, 2);
});

test('foreground bash respects spaces, quotes, pipelines and multiline commands', async t => {
  const dir = await scratch(t);
  const result = await systemShell(dir).exec(buildRemoteCommand("printf 'one\n' | tr a-z A-Z\nprintf 'two'", dir));
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'ONE\ntwo');
});

test('real background job runs and cleans up with system utilities', { timeout: 12000 }, async t => {
  const dir = await scratch(t);
  const job = createRemoteBashJobHooks({ conn: systemShell(dir), cmd: "printf 'hello from job\n' # end",
    cwd: dir, hostId: 'unit', jobDir: join(dir, 'jobs'), pollMs: 20 });
  assert.deepEqual(await job.done, { status: 'completed', detail: 'exit code: 0' });
  assert.equal(job.readOutput(), 'hello from job\n');
  assert.deepEqual(await readdir(join(dir, 'jobs')), []);
});

test('loopback SSH: test a new host before saving, verify the exact endpoint and retry', { timeout: 10000 }, async t => {
  const dir = await scratch(t);
  t.mock.method(os, 'homedir', () => dir);
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const server = new ssh2.Server({ hostKeys: [privateKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', auth => {
      if (auth.method === 'password' && auth.username === 'test' && auth.password === 'test') auth.accept();
      else auth.reject(['password']);
    });
    client.on('session', accept => accept().on('exec', (acceptExec, rejectExec, info) => {
      // Exercise channel EOF and backpressure with a fixed, in-memory echo.
      // Never execute arbitrary incoming commands on the test machine.
      if (info.command === 'binary-echo') {
        const channel = acceptExec();
        channel.on('data', chunk => channel.write(chunk));
        channel.on('end', () => { channel.exit(0); channel.end(); });
        return;
      }
      if (info.command === 'stream-errors') {
        const channel = acceptExec();
        channel.on('error', () => {});
        channel.stderr.on('error', () => {});
        channel.stderr.write(Buffer.alloc(2 * 1024 * 1024 + 11, 42), err => {
          if (err || !channel.writable) return;
          channel.exit(2);
          channel.end();
        });
        return;
      }
      if (info.command !== 'echo ok') return rejectExec();
      const channel = acceptExec();
      channel.write('ok\n');
      channel.exit(0);
      channel.end();
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pool = new SshPool();
  t.after(async () => { await pool.dispose(); server.close(); });
  const svc = new SshRemoteService(new Context(), pool);
  const cfg = { id: 'draft', host: '127.0.0.1', port: server.address().port, user: 'test',
    auth: { type: 'password', password: 'test' } };
  const unknown = await svc.testConnection({ cfg });
  assert.equal(unknown.stage, 'host-key-unknown', unknown.error);
  assert.ok(unknown.trustId);
  await assert.rejects(svc.trustHostKey(unknown.trustId, unknown.rawKeyBase64, 'wrong'), /does not match/);
  await svc.trustHostKey(unknown.trustId, unknown.rawKeyBase64, unknown.fingerprint);
  const saved = await readFile(join(dir, '.ssh', 'known_hosts'), 'utf8');
  assert.ok(saved.startsWith('[127.0.0.1]:' + cfg.port + ' '));
  assert.deepEqual(await svc.testConnection({ cfg }), { ok: true, banner: 'ok' });
  const conn = await pool.acquire(cfg);
  assert.equal(pool.hasLiveConnection(cfg.id), true);
  const input = Buffer.alloc(3 * 1024 * 1024 + 7);
  for (let i = 0; i < input.length; i++) input[i] = i % 256;
  try {
    const result = await conn.execInput('binary-echo', (async function* () {
      for (let i = 0; i < input.length; i += 65536) yield input.subarray(i, i + 65536);
    })(), { timeoutMs: 3000, binary: true });
    assert.equal(result.code, 0);
    assert.equal(result.stdout.length, input.length);
    assert.equal(Buffer.compare(input, result.stdout), 0);
    const small = input.subarray(0, 257);
    const direct = await conn.execInput('binary-echo', small, { timeoutMs: 3000, binary: true });
    assert.deepEqual(direct.stdout, small);
    let bytes = 0, code;
    for await (const item of conn.execStream('stream-errors', { timeoutMs: 3000 })) {
      if ('exitCode' in item) code = item.exitCode;
      else {
        assert.equal(item.stream, 'stderr');
        if (!bytes) await new Promise(resolve => setTimeout(resolve, 20));
        bytes += item.chunk.length;
      }
    }
    assert.equal(code, 2);
    assert.equal(bytes, 2 * 1024 * 1024 + 11);
    assert.equal(conn.busy, 0);
    assert.equal((await conn.exec('echo ok')).stdout, 'ok\n');
  } finally {
    pool.release(conn);
  }
  await pool.invalidate(cfg.id);
  assert.equal(pool.hasLiveConnection(cfg.id), false);
});

test('exec fallback sends binary input once, reads bounded ranges and rejects incomplete transfers', async t => {
  const dir = await scratch(t);
  const p = join(dir, "a b'c");
  const conn = systemShell(dir);
  const writes = [];
  conn.execInput = async (cmd, input) => {
    writes.push(cmd);
    const chunks = [];
    for await (const piece of input) chunks.push(piece);
    const run = spawnSync('/bin/sh', ['-c', cmd], {
      cwd: dir, input: Buffer.concat(chunks), timeout: 4000, encoding: 'utf8',
    });
    if (run.error) throw run.error;
    return { code: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  conn.execBytes = async (cmd, options) => {
    const run = spawnSync('/bin/sh', ['-c', cmd], {
      cwd: dir, timeout: 4000, maxBuffer: options.maxStdoutBytes,
    });
    if (run.error) throw run.error;
    return { code: run.status, stdout: run.stdout, stderr: run.stderr.toString() };
  };
  const fs = new ExecFs(conn);
  const input = Buffer.alloc(1024 * 1024 + 9);
  for (let i = 0; i < input.length; i++) input[i] = i % 251;
  await fs.writeFileAtomic(p, (async function* () { yield input.subarray(0, 3); yield input.subarray(3); })());
  assert.equal(writes.length, 1);
  assert.ok(!writes[0].includes('base64'));
  assert.equal(Buffer.compare(await readFile(p), input), 0);
  assert.equal(Buffer.compare(await fs.readBytes(p, { offset: 7, length: 700_000 }), input.subarray(7, 700_007)), 0);
  await fs.writeFileAtomic(join(dir, 'empty'), Buffer.alloc(0));
  conn.execInput = async () => ({ code: 0, stdout: '2\n' });
  await assert.rejects(fs.writeFileAtomic(p, input), /incomplete upload/);
  assert.equal(Buffer.compare(await readFile(p), input), 0);
  assert.equal((await readdir(dir)).length, 2);
});
