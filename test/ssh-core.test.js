// dsh-ssh-toolkit — unit tests (node --test, no network).
// Covers: command assembly/escaping, known_hosts parsing+verification, SshError
// fields, and the connect failure path against 127.0.0.1:1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { createHmac, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  SshError,
  HOST_KEY_UNKNOWN_STAGE,
  sshKeyFingerprint,
  sshKeyTypeFromBlob,
  shellQuoteSingle,
  buildRemoteCommand,
  parseKnownHosts,
  knownHostsPatterns,
  knownHostsLine,
  checkHostKey,
  verifyHostKey,
  appendKnownHost,
  makeHostVerifier,
  defaultKnownHostsPath,
  SshConn,
  SshPool,
  SftpWrapper,
} from '../src/ssh/pool.js';

// Deterministic keys: entry text is base64 of a known byte string, so
// Buffer.from(str,'base64') re-encodes to exactly the same text.
const KEY_A = Buffer.from('host-key-alpha-123').toString('base64');
const KEY_B = Buffer.from('host-key-beta-456').toString('base64');
const BYTES_A = Buffer.from('host-key-alpha-123');
const BYTES_B = Buffer.from('host-key-beta-456');
const BYTES_X = Buffer.from('host-key-gamma-789');

const KH_SAMPLE = [
  '203.0.113.10 ssh-ed25519 ' + KEY_A,
  '[203.0.113.10]:2222 ssh-ed25519 ' + KEY_B,
  '# comment line',
  '',
  '@cert-authority *.example.com ssh-ed25519 ' + KEY_A,
].join('\n');

test('shellQuoteSingle escapes single quotes and leaves plain text', () => {
  assert.equal(shellQuoteSingle("it's dir"), "'it'\\''s dir'");
  assert.equal(shellQuoteSingle('plain'), "'plain'");
  assert.equal(shellQuoteSingle(''), "''");
});

test('buildRemoteCommand prefixes cd for cwd and passes through otherwise', () => {
  assert.equal(buildRemoteCommand('echo hi', '/data/my dir'), "cd '/data/my dir' && exec bash -c 'echo hi'");
  assert.equal(buildRemoteCommand('echo hi'), 'echo hi');
  assert.equal(buildRemoteCommand('ls -la', "/x/'y'"), "cd '/x/'\\''y'\\''' && exec bash -c 'ls -la'");
});

test('parseKnownHosts parses hosts, ports, markers; skips comments/blank', () => {
  const entries = parseKnownHosts(KH_SAMPLE);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], { marker: undefined, hostPat: '203.0.113.10', keyType: 'ssh-ed25519', key: KEY_A });
  assert.equal(entries[1].hostPat, '[203.0.113.10]:2222');
  assert.equal(entries[2].marker, '@cert-authority');
});

test('knownHostsPatterns covers default and non-default ports', () => {
  assert.deepEqual(knownHostsPatterns('h', 22), ['h']);
  assert.deepEqual(knownHostsPatterns('h', 2222), ['[h]:2222']);
});

test('checkHostKey match/mismatch/unknown', () => {
  const entries = parseKnownHosts(KH_SAMPLE);
  assert.equal(checkHostKey('203.0.113.10', 22, BYTES_A, entries), 'match');
  assert.equal(checkHostKey('203.0.113.10', 2222, BYTES_B, entries), 'match');
  assert.equal(checkHostKey('203.0.113.10', 22, BYTES_X, entries), 'mismatch');
  assert.equal(checkHostKey('other.host', 22, BYTES_A, entries), 'unknown');
});

test('verifyHostKey throws SshError(verify-host-key) on mismatch, accepts acceptNew', () => {
  const entries = parseKnownHosts(KH_SAMPLE);
  assert.doesNotThrow(() => verifyHostKey('203.0.113.10', 22, BYTES_A, entries));
  assert.throws(
    () => verifyHostKey('203.0.113.10', 22, BYTES_X, entries),
    (e) => e instanceof SshError && e.stage === 'verify-host-key' && /mismatch/.test(e.message),
  );
  assert.throws(
    () => verifyHostKey('nope', 22, BYTES_A, entries),
    (e) => e instanceof SshError && /unknown host key/.test(e.message),
  );
  assert.doesNotThrow(() => verifyHostKey('nope', 22, BYTES_A, entries, { acceptNew: true }));
});

// --- known_hosts: hashed entries + default path + missing file semantics ---
const HASH_SALT = Buffer.from('0123456789abcdef0123'); // 20 bytes, OpenSSH random salt length
const HASH_SALT_B64 = HASH_SALT.toString('base64');
const HASH_HOST = 'hash-me.example';
const HASH_DIGEST_B64 = createHmac('sha1', HASH_SALT).update(HASH_HOST).digest('base64');
const KH_HASHED_LINE = '|1|' + HASH_SALT_B64 + '|' + HASH_DIGEST_B64 + ' ssh-ed25519 ' + KEY_A;

test('parseKnownHosts marks OpenSSH hashed entries with salt/hash', () => {
  const entries = parseKnownHosts('# comment\n' + KH_HASHED_LINE + '\n');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].hashed, true);
  assert.equal(entries[0].hashedSalt, HASH_SALT_B64);
  assert.equal(entries[0].hashedHash, HASH_DIGEST_B64);
  assert.equal(entries[0].keyType, 'ssh-ed25519');
});

test('checkHostKey matches OpenSSH hashed entries (HMAC-SHA1 host hash)', () => {
  const entries = parseKnownHosts(KH_HASHED_LINE);
  assert.equal(checkHostKey(HASH_HOST, 22, BYTES_A, entries), 'match');
  assert.equal(checkHostKey(HASH_HOST, 22, BYTES_X, entries), 'mismatch'); // host matches, key mismatch
  assert.equal(checkHostKey('other.example', 22, BYTES_A, entries), 'unknown'); // host not matched
});

test('defaultKnownHostsPath resolves to ~/.ssh/known_hosts', () => {
  assert.equal(defaultKnownHostsPath(), path.join(os.homedir(), '.ssh', 'known_hosts'));
});

test('_readKnownHosts treats a missing file as empty (ENOENT), not a config error', async () => {
  const conn = new SshConn({ id: 'h', knownHostsPath: 'C:\\__no_such_known_hosts_dir__\\known_hosts' });
  const entries = await conn._readKnownHosts();
  assert.deepEqual(entries, []);
});

test('_readKnownHosts falls back to the default path when knownHostsPath is unset', async (t) => {
  // Isolate from the real ~/.ssh/known_hosts: point os.homedir() at a temp dir whose
  // .ssh/known_hosts does not exist, so the default-path fallback reads nothing ([] on ENOENT).
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-ssh-kh-'));
  t.mock.method(os, 'homedir', () => tmp);
  try {
    const conn = new SshConn({ id: 'h' });
    const entries = await conn._readKnownHosts();
    assert.deepEqual(entries, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('makeHostVerifier records SshError host-key-unknown when host unknown', () => {
  const entries = parseKnownHosts(KH_SAMPLE);
  const conn = new SshConn({ id: 'h' });
  const vf = makeHostVerifier(conn, { host: 'nope.example', port: 22, entries, hostId: 'h' });
  let verdict = null;
  vf(BYTES_A, (ok) => { verdict = ok; });
  assert.equal(verdict, false);
  assert.ok(conn.verifyError instanceof SshError);
  assert.equal(conn.verifyError.stage, HOST_KEY_UNKNOWN_STAGE);
  assert.equal(conn.verifyError.isHostKeyUnknown, true);
  assert.equal(conn.verifyError.host, 'nope.example');
  assert.equal(conn.verifyError.rawKeyBase64, BYTES_A.toString('base64'));
  assert.equal(conn.verifyError.fingerprint, sshKeyFingerprint(BYTES_A));
  assert.match(conn.verifyError.message, /unknown host key/);
});

// ── host-key-unknown structured error + idempotent known_hosts append ──
test('verifyHostKey unknown → SshError(stage host-key-unknown) carries fingerprint/rawKey/keyType/host/port', () => {
  const key = Buffer.from('ssh-ed25519\u0000host-key-material-123');
  let caught = null;
  try { verifyHostKey('new.example', 2222, key, []); } catch (e) { caught = e; }
  assert.ok(caught instanceof SshError);
  assert.equal(caught.stage, HOST_KEY_UNKNOWN_STAGE);
  assert.equal(caught.isHostKeyUnknown, true);
  assert.equal(caught.hostId, '');
  assert.equal(caught.host, 'new.example');
  assert.equal(caught.port, 2222);
  assert.equal(caught.rawKeyBase64, key.toString('base64'));
  assert.equal(caught.fingerprint, sshKeyFingerprint(key));
  assert.equal(caught.keyType, sshKeyTypeFromBlob(key));
  assert.ok(/unknown host key/.test(caught.message));
});

test('verifyHostKey mismatch remains a hard reject WITHOUT trust/rawKey/fingerprint fields', () => {
  const entries = parseKnownHosts(KH_SAMPLE);
  let caught = null;
  try { verifyHostKey('203.0.113.10', 22, BYTES_X, entries); } catch (e) { caught = e; }
  assert.ok(caught instanceof SshError);
  assert.equal(caught.stage, 'verify-host-key');
  assert.equal(caught.isHostKeyUnknown, false);
  assert.ok(!('host' in caught));
  assert.ok(!('port' in caught));
  assert.ok(!('fingerprint' in caught));
  assert.ok(!('rawKeyBase64' in caught));
  assert.ok(!('keyType' in caught));
  assert.ok(/mismatch/.test(caught.message));
});

test('sshKeyFingerprint matches OpenSSH SHA256 (no padding, SHA256: prefix)', () => {
  assert.equal(sshKeyFingerprint(Buffer.alloc(0)), 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU'); // known sha256('') value (SHA256 fingerprint is standard base64 with + /)
  assert.ok(/^SHA256:[A-Za-z0-9+/]+$/.test(sshKeyFingerprint(BYTES_A)));
  assert.equal(sshKeyFingerprint(BYTES_A), 'SHA256:' + createHash('sha256').update(BYTES_A).digest('base64').replace(/=+$/, ''));
});

test('sshKeyTypeFromBlob parses the leading algorithm string of an SSH pubkey blob', () => {
  const ed = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 0])]);
  assert.equal(sshKeyTypeFromBlob(ed), 'ssh-ed25519');
  assert.equal(sshKeyTypeFromBlob(BYTES_A), ''); // no length prefix -> parse failure returns ''
  assert.equal(sshKeyTypeFromBlob(Buffer.alloc(0)), '');
});

test('knownHostsLine picks the non-default-port hostpat ([host]:port) and plain host otherwise', () => {
  assert.equal(knownHostsLine('h', 22, 'ssh-ed25519', 'KEY'), 'h ssh-ed25519 KEY');
  assert.equal(knownHostsLine('h', 2222, 'ssh-ed25519', 'KEY'), '[h]:2222 ssh-ed25519 KEY');
});

test('appendKnownHost writes <host> <keytype> <base64>, is idempotent, and newline-safe (temp file)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-ssh-kh-'));
  const fp = path.join(dir, 'known_hosts');
  try {
    const host = 'kh.example'; const port = 2222;
    const keyType = 'ssh-ed25519';
    const keyB64 = Buffer.from('temp-host-key-material').toString('base64');
    const line = knownHostsLine(host, port, keyType, keyB64);
    // 1) First append to file
    const first = await appendKnownHost(fp, host, port, keyType, keyB64);
    assert.equal(first.appended, true);
    assert.equal(first.path, fp);
    assert.ok(readFileSync(fp, 'utf8').includes(line));
    // 2) Idempotent: same host+keytype+key not appended again
    const second = await appendKnownHost(fp, host, port, keyType, keyB64);
    assert.equal(second.appended, false);
    const text2 = readFileSync(fp, 'utf8');
    assert.equal(text2.split(line).length - 1, 1);
    // 3) Newline handling: when file ends with \n, appending second key does not create blank line
    const keyB64b = Buffer.from('another-host-key-material').toString('base64');
    const third = await appendKnownHost(fp, host, port, keyType, keyB64b);
    assert.equal(third.appended, true);
    const text3 = readFileSync(fp, 'utf8').replace(/\s+$/, '');
    const lines = text3.split(/\r?\n/);
    assert.equal(lines.length, 2);
    // 4) Different hosts append independently
    const fourth = await appendKnownHost(fp, 'other.example', 22, keyType, keyB64);
    assert.equal(fourth.appended, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SshError carries hostId/stage/message', () => {
  const e = new SshError({ hostId: 'h1', stage: 'connect', message: 'boom' });
  assert.equal(e.name, 'SshError');
  assert.equal(e.hostId, 'h1');
  assert.equal(e.stage, 'connect');
  assert.equal(e.message, 'boom');
  const e2 = new SshError({ stage: 'x', message: 'm' });
  assert.equal(e2.hostId, '');
});

test('connect to 127.0.0.1:1 fails with SshError stage connect (short timeout)', async () => {
  const cfg = {
    id: 'refused',
    host: '127.0.0.1',
    port: 1,
    user: 'nobody',
    auth: { type: 'password', password: 'x' },
    acceptNew: true,
    connectTimeoutMs: 1_500,
  };
  await assert.rejects(new SshConn(cfg).connect(), (e) => e instanceof SshError && e.stage === 'connect');
  const pool = new SshPool({ maxConnections: 2 });
  await assert.rejects(pool.acquire(cfg), (e) => e instanceof SshError && e.stage === 'connect');
  assert.equal(pool.conns.size, 0, 'failed conn must be evicted from pool');
  await pool.dispose();
});

// SshConn.exec with a fake channel stream: verifies the maxStdoutBytes guard.
function makeFakeExecStream(chunks) {
  const handlers = {};
  const stream = {
    stderr: { on: () => {} },
    on(ev, cb) {
      handlers[ev] = cb;
      if (ev === 'data') setImmediate(() => {
        for (const c of chunks) if (handlers.data) handlers.data(c);
        if (handlers.close) handlers.close(0, null); // Close after data to avoid hanging the event loop
      });
      return stream;
    },
    close() { setImmediate(() => { if (handlers.close) handlers.close(0, null); }); },
  };
  return stream;
}

test('SshConn.exec enforces maxStdoutBytes → SshError stage exec-output-overflow', async () => {
  const conn = new SshConn({ id: 'h' });
  conn._execChannel = async () => makeFakeExecStream([Buffer.from('abcdefghij')]);
  await assert.rejects(
    conn.exec('cat', { maxStdoutBytes: 8 }),
    (e) => e instanceof SshError && e.stage === 'exec-output-overflow' && /8 bytes/.test(e.message),
  );
});

test('SshConn.exec passes through when stdout is under cap', async () => {
  const conn = new SshConn({ id: 'h' });
  conn._execChannel = async () => makeFakeExecStream([Buffer.from('abc')]);
  const r = await conn.exec('cat', { maxStdoutBytes: 8 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'abc');
  assert.equal(r.signal, null);
});

// SftpWrapper.readBytes pipeline: simulates out-of-order responses (EOF before data);
// completion is driven by the stat size, so an early EOF does not truncate the read.
test('SftpWrapper.readBytes handles out-of-order EOF responses', async () => {
  const data = Buffer.from('0123456789abcdef'); // 16 bytes
  const fakeRaw = {
    stat: (p, cb) => cb(null, { size: data.length }),
    open: (p, f, a, cb) => { if (typeof a === 'function') cb = a; cb(null, Buffer.from('h')); },
    read: (handle, buf, off, len, position, cb) => {
      if (position >= data.length) {
        setImmediate(() => cb(null, 0)); // EOF response returns immediately
      } else {
        setTimeout(() => { // Delayed data response to simulate EOF arriving first
          const n = Math.min(len, data.length - position);
          data.copy(buf, off, position, position + n);
          cb(null, n);
        }, 5);
      }
    },
    close: (h, cb) => cb(null),
  };
  const wrapper = new SftpWrapper({ hostId: 'h' }, fakeRaw);
  const out = await wrapper.readBytes('/x', { pipeline: 4, chunk: 8 });
  assert.equal(out.toString('utf8'), '0123456789abcdef');
});

test('SftpWrapper.readBytes returns empty buffer for empty file', async () => {
  const fakeRaw = {
    stat: (p, cb) => cb(null, { size: 0 }),
    open: (p, f, a, cb) => { if (typeof a === 'function') cb = a; cb(null, Buffer.from('h')); },
    read: (h, b, o, l, pos, cb) => cb(null, 0),
    close: (h, cb) => cb(null),
  };
  const wrapper = new SftpWrapper({ hostId: 'h' }, fakeRaw);
  const out = await wrapper.readBytes('/x');
  assert.equal(out.length, 0);
});

test('pool evicts on failed acquire and refuses after dispose', async () => {
  const pool = new SshPool({ maxConnections: 1 });
  const bad = { id: 'a', host: '127.0.0.1', port: 1, user: 'u', auth: { type: 'password', password: 'x' }, acceptNew: true, connectTimeoutMs: 1_000 };
  await assert.rejects(pool.acquire(bad));
  // capacity freed after failure: a waiter queued under a full pool wakes on release
  const wake = new Promise((r) => pool.waiters.push(r));
  pool.release();
  await wake;
  await pool.dispose();
  await assert.rejects(pool.acquire(bad), (e) => e instanceof SshError && e.stage === 'pool-disposed');
});

test('pool evicts an idle connection at capacity instead of hanging forever', async () => {
  const pool = new SshPool({ maxConnections: 1, capacityWaitMs: 10 });
  let disposed = false;
  const idle = { id: 'a', busy: 0, lastUsed: Date.now() - 60_000, dispose: async () => { disposed = true; } };
  pool.conns.set('a', idle);
  await pool._ensureCapacity({ id: 'b' });
  assert.equal(pool.conns.size, 0);
  assert.equal(disposed, true);

  // A connection that is executing is never evicted; the acquire fails clearly.
  const busy = { id: 'a', busy: 1, lastUsed: 0, dispose: async () => {} };
  pool.conns.set('a', busy);
  await assert.rejects(pool._ensureCapacity({ id: 'b' }), (e) => e instanceof SshError && e.stage === 'pool-capacity');
  assert.equal(pool.conns.size, 1);
  await pool.dispose();
});

test('pool idle eviction ignores recently used connections', () => {
  const pool = new SshPool({ maxConnections: 2, idleEvictMs: 2_000 });
  const fresh = { id: 'a', busy: 0, lastUsed: Date.now() };
  const stale = { id: 'b', busy: 0, lastUsed: Date.now() - 60_000 };
  pool.conns.set('a', fresh);
  pool.conns.set('b', stale);
  assert.equal(pool._idleVictim(Date.now()), stale);
  fresh.lastUsed = Date.now() - 120_000;
  assert.equal(pool._idleVictim(Date.now()), fresh);
});

test('SftpWrapper.readBytes reads from offset with a length bound', async () => {
  const data = Buffer.from('0123456789abcdef');
  const positions = [];
  const fakeRaw = {
    stat: (p, cb) => cb(null, { size: data.length }),
    open: (p, f, a, cb) => { if (typeof a === 'function') cb = a; cb(null, Buffer.from('h')); },
    read: (h, b, o, len, position, cb) => {
      positions.push([position, len]);
      const n = Math.max(0, Math.min(len, data.length - position));
      data.copy(b, o, position, position + n);
      cb(null, n);
    },
    close: (h, cb) => cb(null),
  };
  const wrapper = new SftpWrapper({ hostId: 'h' }, fakeRaw);
  const out = await wrapper.readBytes('/x', { offset: 4, length: 6, chunk: 4, pipeline: 1 });
  assert.equal(out.toString('utf8'), '456789');
  assert.deepEqual(positions, [[4, 4], [8, 2]]);
});

test('revocation supersedes matches, with wildcard hosts, separate ports and CA records', () => {
  const entries = parseKnownHosts(KH_SAMPLE + '\n@revoked * ssh-ed25519 ' + KEY_A);
  assert.equal(checkHostKey('203.0.113.10', 22, BYTES_A, entries), 'revoked');
  assert.throws(() => verifyHostKey('203.0.113.10', 22, BYTES_A, entries, { acceptNew: true }), /revoked/);
  assert.equal(checkHostKey('other.example.com', 22, BYTES_A, parseKnownHosts(KH_SAMPLE)), 'unknown');
  assert.equal(checkHostKey('203.0.113.10', 2222, BYTES_A, parseKnownHosts(KH_SAMPLE)), 'mismatch');
  assert.equal(checkHostKey('203.0.113.10', 2223, BYTES_A, parseKnownHosts(KH_SAMPLE)), 'unknown');
});

test('only the exact hashed [host]:port entry matches', () => {
  const h = '[port.example]:2222';
  const digest = createHmac('sha1', HASH_SALT).update(h).digest('base64');
  const entries = parseKnownHosts('|1|' + HASH_SALT_B64 + '|' + digest + ' ssh-ed25519 ' + KEY_A);
  assert.equal(checkHostKey('port.example', 2222, BYTES_A, entries), 'match');
  assert.equal(checkHostKey('port.example', 22, BYTES_A, entries), 'unknown');
});

function commandFixture() {
  const conn = new SshConn({ id: 'mock' });
  const stream = new EventEmitter();
  const calls = [];
  stream.stderr = new EventEmitter();
  stream.signal = s => calls.push(s);
  stream.close = () => { calls.push('close'); stream.emit('close', -1); };
  conn._execChannel = async () => stream;
  return { conn, stream, calls };
}

test('exec shares one output cap between both streams, including stderr before stdout', async () => {
  for (const keepTail of [true, false]) {
    const { conn, stream } = commandFixture();
    const result = conn.exec('test', { maxStdoutBytes: 6, keepTail });
    await Promise.resolve();
    stream.stderr.emit('data', Buffer.from('abcdef'));
    stream.emit('data', Buffer.from('1234'));
    stream.emit('close', 0);
    if (!keepTail) await assert.rejects(result, { stage: 'exec-output-overflow' });
    else {
      const r = await result;
      assert.equal(r.stderr, 'ef');
      assert.equal(r.stdout, '1234');
      assert.deepEqual(r.truncated, { stdout: false, stderr: true });
    }
  }
});

test('timeout and abort only signal the active channel and finish once', async () => {
  for (const cancel of [true, false]) {
    const { conn, calls } = commandFixture();
    const controller = new AbortController();
    const pending = conn.exec('simulated', { timeoutMs: cancel ? 500 : 5, signal: controller.signal });
    await Promise.resolve();
    if (cancel) controller.abort();
    await assert.rejects(pending, { stage: cancel ? 'exec-aborted' : 'exec-timeout' });
    controller.abort();
    assert.deepEqual(calls, ['TERM', 'close']);
  }
});

test('SFTP fills short packets before assembling parallel ranges', async () => {
  const source = Buffer.from('abcdefghijklmn');
  const fs = new SftpWrapper({ hostId: 'test' }, {
    open(p, flags, cb) { cb(null, 'handle'); },
    read(h, buf, off, length, pos, cb) {
      const n = Math.max(0, Math.min(length, 2, source.length - pos));
      if (n) source.copy(buf, off, pos, pos + n);
      setImmediate(() => cb(null, n));
    },
    close(h, cb) { cb(null); },
  });
  const out = await fs.readBytes('/file', { chunk: 5, pipeline: 4 });
  assert.deepEqual(out, source);
});

test('at capacity a newly released session is immediately reusable, but leased tunnels are protected', async t => {
  const pool = new SshPool({ maxConnections: 2 });
  t.after(() => pool.dispose());
  const jump = { busy: 0, leases: 1, lastUsed: 0, dispose: async () => {} };
  const free = { busy: 0, leases: 1, dispose: async () => {} };
  pool.conns.set('jump', jump);
  pool.conns.set('idle', free);
  pool.release(free);
  const wait = t.mock.method(pool, '_waitForCapacity', () => assert.fail('there is already an idle connection'));
  await pool._ensureCapacity({ id: 'next' });
  assert.equal(wait.mock.callCount(), 0);
  assert.deepEqual([...pool.conns.keys()], ['jump']);
});

test('an old transport close cannot disconnect a reconnected host', async () => {
  const conn = new SshConn({ id: 'fixture' });
  const old = conn.client = new EventEmitter();
  old.on('end', conn._onClose);
  old.on('close', conn._onClose);
  old.emit('end');
  assert.equal(conn._dead, true);
  conn._resetDeadState();
  const replacement = conn.client = new EventEmitter();
  old.emit('close');
  assert.equal(conn.client, replacement);
  assert.equal(conn._dead, false);
  await conn.dispose();
});

test('SFTP reopens a closed subsystem without redialing or losing its replacement', async () => {
  const conn = new SshConn({ id: 'fixture' });
  let opens = 0;
  conn.client = { sftp(cb) { opens++; cb(null, new EventEmitter()); } };
  conn._ready = Promise.resolve(conn);
  const [a, b] = await Promise.all([conn.sftp(), conn.sftp()]);
  assert.equal(a.sftp, b.sftp);
  a.sftp.emit('end');
  const next = await conn.sftp();
  a.sftp.emit('close');
  assert.equal((await conn.sftp()).sftp, next.sftp);
  assert.equal(opens, 2);
  await conn.dispose();
});


test('cancel and timeout while opening an exec channel close late arrivals without retry', async () => {
  for (const abort of [false, true]) {
    const signal = new AbortController();
    const conn = new SshConn({ id: 'fixture' });
    let finish, calls = 0, closed = 0;
    conn.client = { exec(cmd, cb) { calls++; finish = cb; } };
    conn._ready = Promise.resolve(conn);
    const operation = conn.exec('fixture', { signal: signal.signal, timeoutMs: abort ? 1000 : 15 });
    if (abort) {
      await new Promise(r => setImmediate(r));
      signal.abort();
    }
    await assert.rejects(operation, { stage: abort ? 'exec-aborted' : 'exec-timeout' });
    finish(null, { close() { closed++; } });
    assert.deepEqual([calls, closed, conn.busy], [1, 1, 0]);
    await conn.dispose();
  }
});

test('command cancellation or a short connect timeout stops waiting for a shared reconnect without running late', { timeout: 3000 }, async () => {
  for (const cancel of [false, true]) {
    const conn = new SshConn({ id: 'fixture', connectTimeoutMs: cancel ? 2000 : 15 });
    const ready = Promise.withResolvers();
    const controller = new AbortController();
    conn._ready = ready.promise;
    let opens = 0;
    conn._doExecChannel = async () => { opens++; throw new Error('unexpected channel'); };
    const operation = conn.exec('fixture', { timeoutMs: 60000, signal: controller.signal });
    if (cancel) controller.abort();
    await assert.rejects(operation, { stage: cancel ? 'exec-aborted' : 'exec-timeout' });
    ready.resolve(conn);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(opens, 0);
    assert.equal(await conn.connect(), conn);
    await conn.dispose();
  }
});

test('simultaneous channel failures use just one replacement connection', async () => {
  const conn = new SshConn({ id: 'fixture' });
  conn.client = {};
  conn._ready = Promise.resolve(conn);
  let dials = 0;
  conn._connectInner = async () => {
    dials++;
    await new Promise(r => setImmediate(r));
    conn.client = { fresh: true };
    return conn;
  };
  conn._doExecChannel = async () => {
    if (!conn.client?.fresh) throw new Error('Not connected');
    return conn.client;
  };
  const channels = await Promise.all(Array.from({ length: 10 }, () => conn._execChannel('fixture')));
  assert.equal(dials, 1);
  assert.ok(channels.every(client => client === conn.client));
  await conn.dispose();
});

test('dispose during setup prevents delayed keys from starting a transport', async () => {
  const conn = new SshConn({ id: 'fixture' });
  let finish;
  conn._readKnownHosts = async () => [];
  conn._loadPrivateKey = () => new Promise(r => { finish = r; });
  const connecting = conn.connect();
  await conn.dispose();
  finish(undefined);
  await assert.rejects(connecting, { stage: 'connect-cancelled' });
  assert.equal(conn.client, null);
});

test('a slow streaming reader applies backpressure and an early return releases its channel', async () => {
  const conn = new SshConn({ id: 'fixture' });
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  let paused = 0, resumed = 0, closed = 0;
  stream.pause = stream.stderr.pause = () => { paused++; };
  stream.resume = stream.stderr.resume = () => { resumed++; };
  stream.close = () => { closed++; stream.emit('close', 0); };
  conn._execChannel = async () => stream;
  const iterator = conn.execStream('fixture');
  const first = iterator.next();
  await new Promise(r => setImmediate(r));
  for (let i = 0; i < 8; i++) (i % 2 ? stream : stream.stderr).emit('data', Buffer.alloc(65536, i));
  assert.equal(paused, 2);
  assert.equal((await first).value.stream, 'stderr');
  for (let i = 1; i < 6; i++) assert.equal((await iterator.next()).value.chunk[0], i);
  assert.equal(resumed, 2);
  await iterator.return();
  assert.equal(closed, 1);
  assert.equal(stream.listenerCount('data') + stream.stderr.listenerCount('data'), 0);
});


test('a channel close does not discard paused stderr or pin busy channels on cancellation', { timeout: 3000 }, async () => {
  for (const cancel of [false, true]) {
    const conn = new SshConn({ id: 'fixture' });
    const stream = new PassThrough({ autoDestroy: false });
    stream.stderr = new PassThrough({ autoDestroy: false });
    stream.close = () => { stream.end(); stream.stderr.end(); };
    stream.on('end', () => stream.emit('close', 2));
    conn.client = { exec(_, cb) { cb(null, stream); } };
    conn._ready = Promise.resolve(conn);
    const iterator = conn.execStream('fixture');
    const first = iterator.next();
    await new Promise(r => setImmediate(r));
    for (let i = 0; i < 10; i++) stream.stderr.write(Buffer.alloc(65536, i));
    assert.ok(stream.stderr.isPaused());
    assert.equal((await first).value.chunk[0], 0);
    if (cancel) {
      await iterator.return();
    } else {
      // ssh2 emits channel close at stdout EOF even if stderr has a tail.
      stream.stderr.end();
      stream.emit('close', 2);
      await new Promise(r => setImmediate(r));
      let bytes = 65536, code;
      for await (const item of iterator) {
        if ('exitCode' in item) code = item.exitCode;
        else bytes += item.chunk.length;
      }
      assert.equal(bytes, 10 * 65536);
      assert.equal(code, 2);
    }
    await new Promise(r => setImmediate(r));
    assert.equal(conn.busy, 0);
    assert.equal(stream.stderr.readableLength, 0);
  }
});

test('cancelling the last capacity waiter drops the queued dial; cancelling one shared waiter preserves the other', async t => {
  const dials = [];
  t.mock.method(SshConn.prototype, '_connectInner', async function () { dials.push(this.id); return this; });
  const pool = new SshPool({ maxConnections: 1, capacityWaitMs: 1000 });
  t.after(() => pool.dispose());
  const a = await pool.acquire({ id: 'a' });
  const alone = new AbortController();
  const b = pool.acquire({ id: 'b' }, { signal: alone.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.waiters.length, 1);
  alone.abort();
  await assert.rejects(b, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.waiters.length, 0);
  assert.equal(pool.pending.has('b'), false);
  const shared = new AbortController();
  const cancel = pool.acquire({ id: 'c' }, { signal: shared.signal });
  const keep = pool.acquire({ id: 'c' });
  await new Promise(resolve => setImmediate(resolve));
  shared.abort();
  await assert.rejects(cancel, { name: 'AbortError' });
  assert.equal(pool.pending.get('c').leases, 1);
  pool.release(a);
  const c = await keep;
  assert.deepEqual(dials, ['a', 'c']);
  pool.release(c);
});

test('a stalled jump tunnel has its own deadline and closes transport channels arriving late', async t => {
  const pool = new SshPool({ getHost: id => ({ id }) });
  t.after(() => pool.dispose());
  const jump = new SshConn({ id: 'jump' });
  let late;
  jump.connect = async () => jump;
  jump.client = { forwardOut(src, port, dest, destPort, cb) { late = cb; } };
  t.mock.method(pool, '_acquire', async () => jump);
  const open = await pool._sock({ id: 'dest', host: 'example.invalid', proxyJump: 'jump', connectTimeoutMs: 10 }, new Set());
  await assert.rejects(open(), { stage: 'proxy-jump', hostId: 'dest', message: /timed out/ });
  let closed = false;
  late(null, { close() { closed = true; } });
  assert.equal(closed, true);
});

test('independent jump chains leave room for targets and drain all queued routes', async t => {
  const hosts = new Map();
  const pool = new SshPool({ maxConnections: 4, capacityWaitMs: 1000, getHost: id => hosts.get(id) });
  t.after(() => pool.dispose());
  let peak = 0;
  t.mock.method(SshConn.prototype, '_connectInner', async function () {
    peak = Math.max(peak, pool.conns.size);
    await new Promise(r => setImmediate(r));
    return this;
  });
  const tasks = Array.from({ length: 12 }, async (_, i) => {
    const jump = 'jump-' + i;
    hosts.set(jump, { id: jump });
    if (i % 3 === 2) {
      const next = 'outer-' + i;
      hosts.set(next, { id: next });
      hosts.get(jump).proxyJump = next;
    }
    const conn = await pool.acquire({ id: 'dest-' + i, proxyJump: jump });
    await new Promise(r => setImmediate(r));
    assert.equal(conn.options.sock.jump.id, jump);
    pool.release(conn);
  });
  await Promise.all(tasks);
  assert.equal(peak, 4);
  assert.equal(pool.waiters.length + pool.routeWaiters.length + pool.pending.size + pool.openingRoutes.size, 0);
  for (const conn of pool.conns.values()) {
    const dependents = [...pool.conns.values()].filter(other => other.options.sock?.jump === conn);
    assert.equal(conn.leases, dependents.length);
  }
});

test('overlapping routes share one hop, and cancelled routes never open their own hop', async t => {
  const pool = new SshPool({ maxConnections: 4, getHost: id => ({ id }) });
  t.after(() => pool.dispose());
  const ready = Promise.withResolvers();
  const dials = [];
  t.mock.method(SshConn.prototype, '_connectInner', async function () {
    dials.push(this.id);
    await ready.promise;
    return this;
  });
  const group = ['a', 'b', 'c'].map(id => pool.acquire({ id, proxyJump: 'shared.invalid' }));
  const controller = new AbortController();
  const other = pool.acquire({ id: 'd', proxyJump: 'another.invalid' }, { signal: controller.signal });
  await new Promise(r => setImmediate(r));
  assert.equal(pool.pending.get('shared.invalid').leases, 3);
  assert.equal(pool.routeWaiters.length, 1);
  controller.abort();
  await assert.rejects(other, { name: 'AbortError' });
  ready.resolve();
  for (const conn of await Promise.all(group)) pool.release(conn);
  assert.deepEqual(dials.sort(), ['a', 'b', 'c', 'shared.invalid']);
  assert.equal(pool.routeWaiters.length, 0);
});

test('abort, invalidation and a late dial failure can release a shared jump only once', async t => {
  const pool = new SshPool({ maxConnections: 2, getHost: id => ({ id }) });
  t.after(() => pool.dispose());
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  t.mock.method(SshConn.prototype, '_connectInner', async function () {
    if (this.id === 'jump') return this;
    started.resolve();
    return delayed.promise;
  });
  const jump = await pool.acquire({ id: 'jump' });
  const controller = new AbortController();
  const operation = pool.acquire({ id: 'dest', proxyJump: 'jump' }, { signal: controller.signal });
  await started.promise;
  assert.equal(jump.leases, 2);
  controller.abort();
  await pool.invalidate('dest');
  await assert.rejects(operation, { name: 'AbortError' });
  delayed.reject(new Error('late failure'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(jump.leases, 1);
  assert.equal(pool._idleVictim(Date.now(), 0), null);
  pool.release(jump);
});

test('impossible jump chains fail before a dial or capacity wait', async t => {
  const pool = new SshPool({ maxConnections: 1, getHost: id => ({ id, host: 'jump.invalid' }) });
  t.after(() => pool.dispose());
  const dial = t.mock.method(SshConn.prototype, '_connectInner', () => assert.fail('impossible jump chain'));
  await assert.rejects(pool.acquire({ id: 'host', proxyJump: 'jump' }), { stage: 'pool-capacity' });
  assert.equal(pool.waiters.length, 0);
  assert.equal(dial.mock.callCount(), 0);
});

test('pool stays bounded when many hosts and concurrent consumers compete', async t => {
  const pool = new SshPool({ maxConnections: 3, capacityWaitMs: 1000 });
  t.after(() => pool.dispose());
  let high = 0;
  t.mock.method(SshConn.prototype, '_connectInner', async function () {
    high = Math.max(high, pool.conns.size);
    await new Promise(resolve => setImmediate(resolve));
    return this;
  });
  for (let round = 0; round < 10; round++) {
    await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const conn = await pool.acquire({ id: 'fixture' + (i % 20) });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(pool.conns.get(conn.id), conn);
      pool.release(conn);
    }));
    assert.equal(pool.waiters.length + pool.pending.size + pool.retired.size, 0);
    assert.ok([...pool.conns.values()].every(c => c.leases === 0));
  }
  assert.equal(high, 3);
});


test('streaming command stops on the combined stdout/stderr cap, timeout or cancellation', async () => {
  for (const stage of ['exec-output-overflow', 'exec-aborted', 'exec-timeout']) {
    const conn = new SshConn({ id: 'fixture' });
    const stream = new EventEmitter();
    stream.stderr = new EventEmitter();
    let closed = 0;
    stream.close = () => { closed++; stream.emit('close', 1); };
    conn._execChannel = async () => stream;
    const controller = new AbortController();
    const iterator = conn.execStream('fixture', { signal: controller.signal, timeoutMs: stage === 'exec-timeout' ? 8 : 1000, maxStdoutBytes: 5 });
    const result = iterator.next();
    await new Promise(resolve => setImmediate(resolve));
    if (stage === 'exec-output-overflow') {
      stream.emit('data', Buffer.from('123'));
      stream.stderr.emit('data', Buffer.from('456'));
    } else if (stage === 'exec-aborted') controller.abort();
    await assert.rejects(result, { stage });
    assert.equal(closed, 1);
  }
});
