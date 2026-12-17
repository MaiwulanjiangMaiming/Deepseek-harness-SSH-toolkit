// Local-only tests. Shell operations use disposable files. The loopback SSH
// fixture acknowledges only the literal connection probe, never runs client text.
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
});
