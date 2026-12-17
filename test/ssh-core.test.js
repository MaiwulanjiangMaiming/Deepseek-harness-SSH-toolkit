// dsh-ssh-toolkit — unit tests (node --test, no network).
// Covers: command assembly/escaping, known_hosts parsing+verification, SshError
// fields, and the connect failure path against 127.0.0.1:1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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
