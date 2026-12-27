// dsh-ssh-toolkit — SSH connection core.
// Plain ESM, depends only on ssh2. Provides:
//   SshError, shellQuoteSingle/buildRemoteCommand, known_hosts helpers,
//   SshConn (exec / execStream / sftp), SshPool (acquire/release/invalidate/testConnection/dispose).
import { createHmac, createHash, randomUUID } from 'node:crypto';
import { matchesHost } from '../hosts/patterns.js';
import { waitForShared } from '../async.js';
import { readFile, stat, appendFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { ExecFs } from './exec-fs.js'; // exec+base64 fallback used when SFTP is disabled

// TOFU structured error stage: when the hostVerifier hits 'unknown', the SshError
// carries this stage plus fingerprint/rawKeyBase64/keyType for the frontend dialog
// to show the fingerprint and save trust.
export const HOST_KEY_UNKNOWN_STAGE = 'host-key-unknown';

export class SshError extends Error {
  constructor({ hostId, stage, message, cause, host, port, fingerprint, rawKeyBase64, keyType }) {
    super(message);
    this.name = 'SshError';
    this.hostId = hostId ?? '';
    this.stage = stage ?? 'unknown';
    if (host !== undefined) this.host = host;
    if (port !== undefined) this.port = port;
    if (fingerprint !== undefined) this.fingerprint = fingerprint;
    if (rawKeyBase64 !== undefined) this.rawKeyBase64 = rawKeyBase64;
    if (keyType !== undefined) this.keyType = keyType;
    if (cause !== undefined) this.cause = cause;
  }

  // Hitting 'unknown' (not 'mismatch') is the trustable path (TOFU).
  get isHostKeyUnknown() { return this.stage === HOST_KEY_UNKNOWN_STAGE; }

  // Explicit JSON serialization so structured fields survive in-process JSON round-trips (wire/debug).
  toJSON() {
    const out = { name: this.name, message: this.message, hostId: this.hostId, stage: this.stage };
    if (this.host !== undefined) out.host = this.host;
    if (this.port !== undefined) out.port = this.port;
    if (this.fingerprint !== undefined) out.fingerprint = this.fingerprint;
    if (this.rawKeyBase64 !== undefined) out.rawKeyBase64 = this.rawKeyBase64;
    if (this.keyType !== undefined) out.keyType = this.keyType;
    return out;
  }
}

function isNotConnectedError(err) {
  const msg = err?.message ?? String(err);
  return err?.stage === 'not-connected' || msg.includes('Not connected');
}

// ---------- command assembly (single-quote escape: ' -> '\'' ) ----------
export function shellQuoteSingle(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

export function buildRemoteCommand(cmd, cwd) {
  return cwd ? 'cd ' + shellQuoteSingle(cwd) + ' && exec bash -c ' + shellQuoteSingle(cmd) : cmd;
}

// ---------- known_hosts ----------
// Line: [marker] hostpat keytype base64key [comment]; hostpat = host | host:port | [host]:port | hashed | wildcard.
// Supports exact host/port match plus OpenSSH hashed entries (|1|<saltB64>|<hashB64>,
// HashKnownHosts yes), wildcard patterns, negations and comma-separated aliases.
export function parseKnownHosts(text) {
  const entries = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    let i = 0;
    let marker;
    if (parts[i] === '@cert-authority' || parts[i] === '@revoked') marker = parts[i++];
    const hostPat = parts[i++];
    const keyType = parts[i++];
    const key = parts[i++];
    if (!hostPat || !keyType || !key) continue;
    const entry = { marker, hostPat, keyType, key };
    // hashed hostpat: |1|<saltB64>|<hashB64> — OpenSSH host_hash = HMAC-SHA1(salt, host)
    if (hostPat.startsWith('|')) {
      const seg = hostPat.split('|'); // ['', '1', salt, hash]
      if (seg[1] === '1' && seg[2] && seg[3]) {
        entry.hashed = true;
        entry.hashedSalt = seg[2];
        entry.hashedHash = seg[3];
      }
    }
    entries.push(entry);
  }
  return entries;
}

export function knownHostsPatterns(host, port) {
  return [port && port !== 22 ? '[' + host + ']:' + port : host];
}

export function checkHostKey(host, port, key, entries) {
  const [endpoint] = knownHostsPatterns(host, port);
  const b64 = key.toString('base64');
  let result = 'unknown';
  for (const e of entries) {
    if (!e || e.marker === '@cert-authority') continue;
    const matches = e.hashed
      ? createHmac('sha1', Buffer.from(e.hashedSalt, 'base64')).update(endpoint).digest('base64') === e.hashedHash
      : matchesHost(e.hostPat.split(','), endpoint);
    if (!matches) continue;
    if (e.marker === '@revoked') {
      if (e.key === b64) return 'revoked';
      continue;
    }
    if (e.key === b64) result = 'match';
    else if (result === 'unknown') result = 'mismatch';
  }
  return result;
}

// OpenSSH-style SHA256 fingerprint: base64(SHA256(rawKey)) without trailing '=' padding,
// prefixed "SHA256:" (matches ssh-keygen -lf).
export function sshKeyFingerprint(key) {
  const b64 = createHash('sha256').update(key).digest('base64');
  return 'SHA256:' + b64.replace(/=+$/, '');
}

// Parse the algorithm name from the first field of an SSH public-key blob:
// <uint32 len><algo bytes><...>. Returns '' on failure.
export function sshKeyTypeFromBlob(key) {
  try {
    if (!Buffer.isBuffer(key) || key.length < 5) return '';
    const len = key.readUInt32BE(0);
    if (len <= 0 || 4 + len > key.length) return '';
    return key.toString('utf8', 4, 4 + len);
  } catch {
    return '';
  }
}

// Throws SshError on mismatch (hard reject, stage 'verify-host-key'; v1 offers no
// "still trust" override) or — unless acceptNew — on unknown, in which case the stage
// is 'host-key-unknown' with host/port/fingerprint/rawKeyBase64/keyType set for the
// frontend TOFU dialog.
export function verifyHostKey(host, port, key, entries, opts = {}) {
  const v = checkHostKey(host, port, key, entries);
  const where = opts.knownHostsPath ? ' (' + opts.knownHostsPath + ')' : '';
  if (v === 'match') return;
  if (v === 'unknown' && opts.acceptNew) return; // dev/test fallback only
  const addr = host + ':' + (port ?? 22);
  if (v === 'unknown') {
    throw new SshError({
      hostId: opts.hostId ?? '',
      stage: HOST_KEY_UNKNOWN_STAGE,
      message: 'unknown host key for ' + addr + where,
      host,
      port: port ?? 22,
      fingerprint: sshKeyFingerprint(key),
      rawKeyBase64: key.toString('base64'),
      keyType: sshKeyTypeFromBlob(key),
    });
  }
  // mismatch: stay a hard reject (current stage; no fingerprint/rawKey; no trust option)
  throw new SshError({
    hostId: opts.hostId ?? '',
    stage: 'verify-host-key',
    message: (v === 'revoked' ? 'revoked host key for ' : 'host key mismatch for ') + addr + where,
  });
}

// ssh2 hostVerifier: records rejection reason on connState for surfacing as SshError.
export function makeHostVerifier(connState, opts) {
  return (key, verify) => {
    let err = null;
    try { verifyHostKey(opts.host, opts.port, key, opts.entries, opts); }
    catch (e) { err = e; }
    connState.verifyError = err;
    verify(err == null);
  };
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// OpenSSH default known_hosts path: ~/.ssh/known_hosts (os.homedir() resolves on Windows).
// Single source of truth for settings.js HostConfigSchema.knownHostsPath's default.
export function defaultKnownHostsPath() {
  return path.join(os.homedir(), '.ssh', 'known_hosts');
}

// Build one known_hosts line (no newline): <hostpat> <keytype> <base64>.
// hostpat uses the non-default-port form from knownHostsPatterns ([host]:port or host), matching verification.
export function knownHostsLine(host, port, keyType, keyBase64) {
  const pats = knownHostsPatterns(host, port);
  return pats[pats.length - 1] + ' ' + keyType + ' ' + keyBase64;
}

// Append one user-confirmed host public key to known_hosts (TOFU trust-save path).
// Idempotent: does not re-append when host+keytype+key (plain entry) already exists;
// newline-safe (appends fine whether or not the file ends with a newline / is empty).
// Security: the caller must pass the exact key the user saw (the frontend returns the
// rawKeyBase64 captured on failure); the host never re-handshakes to fetch the key
// (avoids TOCTOU). keyType is derived from rawKey as a fallback.
// @returns { appended: boolean, path }
export async function appendKnownHost(path, host, port, keyType, keyBase64, opts = {}) {
  const fp = expandHome(path);
  let text = '';
  try {
    text = await readFile(fp, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') text = '';
    else {
      throw new SshError({
        hostId: opts.hostId ?? '',
        stage: 'trust-host-key',
        message: 'cannot read known_hosts ' + path + ': ' + err.message,
        cause: err,
      });
    }
  }
  if (/[\s,*?!|#@]/.test(host) || !/^[\w.@+-]+$/.test(keyType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(keyBase64)) {
    throw new SshError({ stage: 'trust-host-key', message: 'invalid known_hosts fields' });
  }
  const status = checkHostKey(host, port, Buffer.from(keyBase64, 'base64'), parseKnownHosts(text));
  if (status === 'revoked' || (opts.requireUnknown && status === 'mismatch')) {
    throw new SshError({ stage: 'trust-host-key', message: 'host key revoked or changed since confirmation' });
  }
  if (status === 'match') return { appended: false, path };
  const line = knownHostsLine(host, port, keyType, keyBase64);
  if (fp === defaultKnownHostsPath()) await mkdir(os.homedir() + '/.ssh', { recursive: true, mode: 0o700 });
  await appendFile(fp, (text && !text.endsWith('\n') ? '\n' : '') + line + '\n', { mode: 0o600 });
  return { appended: true, path };
}

// ---------- SshConn ----------
export class SshConn {
  constructor(cfg = {}, options = {}) {
    this.id = cfg.id ?? '';
    this.cfg = cfg;
    this.options = options;
    this.client = null;
    this._ready = null;       // connect promise (idempotent)
    this._generation = 0;     // invalidate delayed dials on dispose/reconnect
    this._sftpPromise = null;
    this._authenticated = false;
    this._sftpUnavailable = false;
    this._sftpRetryAt = 0;
    this.verifyError = null;  // set by makeHostVerifier
    this._dead = false; // becomes true when the underlying ssh2 client emits close unexpectedly
    this.busy = 0; // in-flight exec/execStream calls; the pool never evicts a busy connection
    this.lastUsed = Date.now();
    this.leases = 0; // callers, including live tunnels, keep their transport until release
    this._isClosing = false; // true while dispose() is intentionally closing the client
    // Called when the ssh2 client dies unexpectedly (keepalive failure, network drop, remote close).
    // Marks the connection as dead and clears cached state so the next connect() can rebuild.
    // Ignored when the close was caused by an intentional dispose().
    const conn = this;
    this._onClose = function () {
      // One socket can report end, error and close in different turns. An
      // old socket's late close must not disconnect its replacement.
      if (conn._isClosing || this !== conn.client) return;
      conn._dead = true;
      conn._authenticated = false;
      conn.client = null;
      conn._ready = null;
      conn._sftpPromise = null;
      conn._sftpUnavailable = false;
      conn.fsPlatform = undefined;
    };
  }

  get hostId() { return this.id; }

  // Clear cached state after a dead connection so the next connect() rebuilds from scratch.
  _resetDeadState() {
    this._authenticated = false;
    this._dead = false;
    this._isClosing = false;
    this._ready = null;
    this.client = null;
    this._sftpPromise = null;
    this._sftpUnavailable = false;
    this.verifyError = null;
  }

  async _loadPrivateKey() {
    const auth = this.cfg.auth;
    if (auth?.type === 'password') return undefined;
    if (auth && auth.type === 'key' && auth.privateKeyPath) return readFile(expandHome(auth.privateKeyPath));
    // No explicit identity: prefer the agent, but fall back to the standard
    // ~/.ssh identities. The desktop app is launched by launchd and often has no
    // SSH_AUTH_SOCK, which would otherwise leave key-auth hosts unusable.
    if (process.env.SSH_AUTH_SOCK) return undefined;
    const fallback = await defaultIdentity();
    return fallback === undefined ? undefined : readFile(fallback);
  }

  async _readKnownHosts() {
    const p = this.cfg.knownHostsPath || defaultKnownHostsPath();
    try { return parseKnownHosts(await readFile(expandHome(p), 'utf8')); }
    catch (err) {
      if (err && err.code === 'ENOENT') return []; // missing file = no records (same meaning as OpenSSH), not a config error
      if (this.cfg.acceptNew) return [];
      throw new SshError({ hostId: this.id, stage: 'known-hosts', message: 'cannot read known_hosts ' + p + ': ' + err.message, cause: err });
    }
  }

  async connect() {
    // Lazy reconnect: a dead connection clears its cached promise so the next call rebuilds.
    if (this._dead) this._resetDeadState();
    if (this._ready) return this._ready;
    const generation = ++this._generation;
    this._ready = (async () => {
      try {
        return await this._connectInner(generation);
      } catch (err) {
        // An older dial must not clear the state of a newer connection.
        if (generation === this._generation) {
          this._ready = null;
          this._dead = true;
        }
        // Unified error surface: bottom-level errors (private key / known_hosts reads) carry hostId/stage too
        if (err instanceof SshError) throw err;
        throw new SshError({ hostId: this.id, stage: 'connect', message: err?.message ?? String(err), cause: err });
      }
    })();
    return this._ready;
  }

  async _connectInner(generation) {
    const cancelled = () => new SshError({ hostId: this.id, stage: 'connect-cancelled', message: 'SSH connection was closed' });
    // Loading the transport is unnecessary for local-only sessions. These
    // independent reads can also run while Node resolves the SSH library.
    const [entries, privateKey, { Client }] = await Promise.all([
      this._readKnownHosts(), this._loadPrivateKey(), import('ssh2'),
    ]);
    if (generation !== this._generation) throw cancelled();
    const client = new Client();
    this.client = client;
    // Track intentional close to avoid marking dispose as a dead connection.
    this._isClosing = false;
    this._dead = false;
    this.fsPlatform = undefined;
    const { host, port = 22, user } = this.cfg;
    const opts = {
      host, port, username: user,
      readyTimeout: this.cfg.connectTimeoutMs ?? 10_000,
      keepaliveInterval: this.cfg.keepaliveIntervalMs ?? 15_000,
      hostVerifier: makeHostVerifier(this, {
        host, port, entries,
        acceptNew: this.cfg.acceptNew,
        hostId: this.id,
        knownHostsPath: this.cfg.knownHostsPath,
      }),
    };
    if (typeof this.options.sock === 'function') {
      opts.sock = await this.options.sock();
      if (generation !== this._generation) {
        opts.sock?.destroy?.();
        throw cancelled();
      }
    }
    const auth = this.cfg.auth;
    if (auth?.type === 'password') opts.password = auth.password;
    else if (privateKey) opts.privateKey = privateKey;
    if (process.env.SSH_AUTH_SOCK) opts.agent = process.env.SSH_AUTH_SOCK; // agent auth fallback
    await new Promise((resolve, reject) => {
      let settled = false;
      const gone = () => {
        if (settled) return;
        settled = true;
        reject(new SshError({ hostId: this.id, stage: 'connect', message: 'SSH closed before authentication completed' }));
      };
      client.once('end', gone);
      client.once('close', gone);
      client.once('ready', () => {
        if (settled) return;
        settled = true;
        client.off('end', gone);
        client.off('close', gone);
        client.on('close', this._onClose);
        client.on('end', this._onClose);
        client.on('error', this._onClose);
        resolve();
      });
      client.on('error', (err) => {
        if (settled) return;
        settled = true;
        // When the hostVerifier rejects (unknown/mismatch), ssh2 only reports
        // "Host denied (verification failed)" — override with our own verify-host-key
        // category message so the user/UI sees the concrete reason. On unknown (TOFU)
        // the fingerprint/rawKeyBase64/keyType/host/port are carried out for the
        // frontend dialog to show the fingerprint and call trustHostKey.
        const vErr = this.verifyError;
        reject(new SshError({
          hostId: this.id,
          stage: vErr ? vErr.stage : 'connect',
          message: vErr ? vErr.message : err.message,
          cause: err,
          ...(vErr ? {
            host: vErr.host, port: vErr.port, fingerprint: vErr.fingerprint,
            rawKeyBase64: vErr.rawKeyBase64, keyType: vErr.keyType,
          } : {}),
        }));
      });
      client.connect(opts);
    });
    if (this.verifyError) { await this._close(); throw this.verifyError; }
    if (generation !== this._generation || this.client !== client) throw cancelled();
    this._authenticated = true;
    return this;
  }

  async _close() {
    this._authenticated = false;
    this._generation++;
    if (this.client) {
      const c = this.client;
      // Mark intentional shutdown so the 'close' handler does not flag this as dead.
      this._isClosing = true;
      try { c.removeListener('close', this._onClose); } catch { /* noop */ }
      try { c.removeListener('end', this._onClose); } catch { /* noop */ }
      try { c.removeListener('error', this._onClose); } catch { /* noop */ }
      this.client = null;
      this._sftpPromise = null;
      this._sftpUnavailable = false; // reset the probe after reconnect (a fresh SshConn already resets; this is a safety net)
      try { c.end(); } catch { /* noop */ }
    } else {
      // Even without a client, clear dead state on explicit dispose so a later
      // connect starts clean.
      this._isClosing = true;
    }
    // Reset closing flag after the synchronous end() call; asynchronous 'close'
    // will be ignored due to listener removal, but keep flag for safety.
    this._isClosing = false;
    // Clear dead marker on intentional close so a subsequent connect rebuilds normally.
    this._dead = false;
    this._ready = null;
  }

  _ensureOpen() {
    if (!this.client) throw new SshError({ hostId: this.id, stage: 'not-connected', message: 'connection not open (host ' + (this.cfg.host ?? this.id) + ')' });
  }

  _openChannel(stage, start, opts = {}) {
    const timeout = opts.timeoutMs || this.cfg.connectTimeoutMs || 10_000;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, channel) => {
        if (settled) {
          // The server can still open a channel after a timeout or abort.
          if (channel) {
            channel.on?.('error', () => {});
            try { stage === 'sftp-open' ? channel.end() : channel.close(); } catch { /* already closed */ }
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', abort);
        if (error) reject(error instanceof SshError ? error
          : new SshError({ hostId: this.id, stage, message: error.message, cause: error }));
        else resolve(channel);
      };
      const abort = () => finish(opts.signal.reason instanceof SshError ? opts.signal.reason
        : new SshError({ hostId: this.id, stage: 'exec-aborted', message: 'command cancelled' }));
      // Exec shares the opening deadline across its reconnect attempt.
      const timer = stage === 'exec-open' ? undefined : setTimeout(() => finish(new SshError({
        hostId: this.id, stage,
        message: 'channel open timed out after ' + timeout + 'ms',
      })), timeout);
      opts.signal?.addEventListener('abort', abort, { once: true });
      if (opts.signal?.aborted) return abort();
      try { start(finish); } catch (error) { finish(error); }
    });
  }

  async _doExecChannel(cmd, opts = {}) {
    this._ensureOpen();
    const full = buildRemoteCommand(cmd, opts.cwd);
    const stream = await this._openChannel('exec-open', cb => this.client.exec(full, cb), opts);
    // Hold the connection out of the pool's eviction set until the channel closes;
    // a long exec must never be evicted to make room for another host.
    this.busy += 1;
    let released = false;
    const releaseBusy = () => {
      if (released) return;
      released = true;
      this.busy = Math.max(0, this.busy - 1);
      this.lastUsed = Date.now();
      if (!this.busy && !this.leases) this.options.onIdle?.();
    };
    stream.once('close', releaseBusy);
    stream.once('error', releaseBusy);
    return stream;
  }

  async _openWithReconnect(stage, open, signal) {
    signal?.throwIfAborted();
    const ready = this.connect();
    const generation = this._generation;
    try {
      await waitForShared(ready, signal);
      signal?.throwIfAborted();
      return await open();
    } catch (err) {
      if (!isNotConnectedError(err)) throw err;
      // Only retry an unopened channel. Concurrent failures on the same
      // transport join the first redial rather than each replacing it.
      if (generation === this._generation) this._dead = true;
      else if (!this._ready) throw err;
      try {
        await waitForShared(this.connect(), signal);
        signal?.throwIfAborted();
        return await open();
      } catch (err2) {
        if (err2?.stage === 'exec-aborted' || err2?.stage === 'exec-timeout') throw err2;
        throw new SshError({ hostId: this.id, stage, message: 'reconnect failed after disconnect: ' + (err2?.message ?? String(err2)), cause: err2 });
      }
    }
  }

  async _execChannel(cmd, opts = {}) {
    // A long-running command may have a generous execution budget. Opening
    // its channel (including a redial) still uses the connection timeout.
    const ms = Math.min(opts.timeoutMs || Infinity, this.cfg.connectTimeoutMs || 10_000);
    const deadline = new AbortController();
    const signal = opts.signal ? AbortSignal.any([deadline.signal, opts.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(new SshError({
      hostId: this.id, stage: 'exec-timeout', message: 'channel open timed out after ' + ms + 'ms',
    })), ms);
    try {
      return await this._openWithReconnect('exec-open', () => this._doExecChannel(cmd, { ...opts, signal }), signal);
    } catch (err) {
      if (signal.aborted) {
        if (deadline.signal.aborted) throw deadline.signal.reason;
        throw new SshError({ hostId: this.id, stage: 'exec-aborted', message: 'command cancelled' });
      }
      throw err;
    } finally { clearTimeout(timer); }
  }

  // Binary transfers through the exec channel for hosts without SFTP.
  // Keep these explicit so older exec-only adapters can still use base64.
  execInput(cmd, input, opts) { return this.exec(cmd, { ...opts, input }); }
  execBytes(cmd, opts) { return this.exec(cmd, { ...opts, binary: true }); }

  async exec(cmd, opts = {}) {
    opts.signal?.throwIfAborted();
    const start = performance.now();
    const stream = await this._execChannel(cmd, opts);
    const limit = Math.max(0, opts.maxStdoutBytes ?? Infinity);
    const chunks = [];
    const truncated = { stdout: false, stderr: false };
    let bytes = 0, first = 0;
    let writer;
    const outcome = new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', abort);
        fn(value);
      };
      const stop = (stage, message) => {
        if (done) return;
        finish(reject, new SshError({ hostId: this.id, stage, message }));
        // SSH signals are scoped to this exec channel. Matching command strings
        // with pkill could terminate a different session running the same job.
        try { stream.signal?.('TERM'); } catch { /* server may not support signals */ }
        try { stream.close(); } catch { /* already closed */ }
      };
      const abort = () => stop('exec-aborted', 'command cancelled');
      const timer = opts.timeoutMs
        ? setTimeout(() => stop('exec-timeout', 'exec timed out after ' + opts.timeoutMs + 'ms'),
          opts.input !== undefined ? opts.timeoutMs : Math.max(1, opts.timeoutMs - (performance.now() - start)))
        : undefined;
      const accept = (channel, data) => {
        if (done || !data.length) return;
        bytes += data.length;
        if (bytes > limit && !opts.keepTail) {
          stop('exec-output-overflow', 'exec output exceeded ' + limit + ' bytes');
          return;
        }
        chunks.push({ channel, data });
        // Retain the last N bytes in arrival order across both output streams.
        while (bytes > limit) {
          const item = chunks[first];
          const drop = Math.min(item.data.length, bytes - limit);
          truncated[item.channel] = true;
          if (drop === item.data.length) chunks[first++] = null;
          else item.data = item.data.subarray(drop);
          bytes -= drop;
        }
        if (first > 1024 && first * 2 > chunks.length) { chunks.splice(0, first); first = 0; }
      };
      stream.on('data', d => accept('stdout', d));
      stream.stderr.on('data', d => accept('stderr', d));
      stream.on('close', (c, sig) => finish(resolve, { code: c ?? -1, signal: sig ?? null }));
      stream.on('error', e => finish(reject, new SshError({ hostId: this.id, stage: 'exec', message: e.message, cause: e })));
      opts.signal?.addEventListener('abort', abort, { once: true });
      if (opts.signal?.aborted) abort();
      if (opts.input !== undefined && !done) {
        // Honour SSH channel backpressure. For uploads the timeout measures
        // inactivity, not total file duration.
        async function* input() {
          const data = opts.input;
          const chunks = typeof data === 'string' || ArrayBuffer.isView(data) ? [data] : data;
          for await (const chunk of chunks) {
            if (done) throw new Error('SSH channel closed during upload');
            timer?.refresh();
            yield chunk;
          }
        }
        writer = pipeline(input(), stream, { signal: opts.signal }).catch(error => {
          stop('exec-input', error.message);
          throw error;
        });
      }
    });
    const [settled] = await Promise.all([outcome, writer]);
    const output = { stdout: [], stderr: [] };
    for (let i = first; i < chunks.length; i++) output[chunks[i].channel].push(chunks[i].data);
    return {
      ...settled, stdout: opts.binary ? Buffer.concat(output.stdout) : Buffer.concat(output.stdout).toString('utf8'),
      stderr: Buffer.concat(output.stderr).toString('utf8'),
      ...(opts.keepTail ? { truncated } : {}),
    };
  }

  // Yields {stream:'stdout'|'stderr', chunk:Buffer}, then a final {exitCode:number}.
  async *execStream(cmd, opts = {}) {
    const start = performance.now();
    const stream = await this._execChannel(cmd, opts);
    const queue = [];
    const highWater = 512 * 1024;
    let head = 0, buffered = 0, total = 0, paused = false;
    const limit = Math.max(0, opts.maxStdoutBytes ?? Infinity);
    let ended = false, error, exitCode = -1, wake;
    const notify = () => { wake?.(); wake = undefined; };
    function enqueue(channel, chunk) {
      if (ended || !chunk.length) return;
      total += chunk.length;
      if (total > limit) { stop('exec-output-overflow', 'exec output exceeded ' + limit + ' bytes'); return; }
      buffered += chunk.length;
      queue.push({ stream: channel, chunk });
      if (!paused && (buffered >= highWater || queue.length - head >= 1024)) {
        paused = true;
        stream.pause?.();
        stream.stderr.pause?.();
      }
      notify();
    }
    const stdout = d => enqueue('stdout', d);
    const stderr = d => enqueue('stderr', d);
    const finish = () => { ended = true; notify(); };
    const close = c => {
      if (ended) return;
      exitCode = c ?? -1;
      // ssh2 can emit channel close when stdout ends even if stderr is
      // paused with unread data. Let the consumer drain that stream too.
      if (stream.stderr.readableLength && !stream.stderr.destroyed) {
        stream.stderr.once('end', finish);
        stream.stderr.once('close', finish);
      } else finish();
    };
    const fail = cause => {
      if (ended) return;
      error = new SshError({ hostId: this.id, stage: 'exec-stream', message: cause.message, cause });
      finish();
    };
    const stop = (stage, message) => {
      if (ended) return;
      error = new SshError({ hostId: this.id, stage, message });
      queue.length = head = 0;
      finish();
      try { stream.signal?.('TERM'); } catch { /* optional */ }
      try { stream.close(); } catch { /* already closed */ }
    };
    const abort = () => stop('exec-aborted', 'command cancelled');
    const timer = opts.timeoutMs ? setTimeout(() => stop('exec-timeout', 'exec stream timed out'),
      Math.max(1, opts.timeoutMs - (performance.now() - start))) : null;
    stream.on('error', fail);
    stream.on('close', close);
    stream.on('data', stdout);
    stream.stderr.on('data', stderr);
    opts.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (opts.signal?.aborted) abort();
      while (head < queue.length || !ended) {
        if (head === queue.length) {
          await new Promise(resolve => { wake = resolve; });
          continue;
        }
        const item = queue[head];
        queue[head++] = null;
        buffered -= item.chunk.length;
        if (head >= 1024 || head === queue.length) { queue.splice(0, head); head = 0; }
        if (paused && buffered < highWater / 2 && queue.length - head < 512) {
          paused = false;
          stream.resume?.();
          stream.stderr.resume?.();
        }
        yield item;
      }
      if (error) throw error;
      yield { exitCode };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      if (!ended) abort();
      stream.off?.('data', stdout);
      stream.stderr.off?.('data', stderr);
      stream.off?.('close', close);
      stream.off?.('error', fail);
      stream.stderr.off?.('end', finish);
      stream.stderr.off?.('close', finish);
      // A cancelled consumer can leave stdout paused. ssh2 waits for its
      // end event before reporting close and releasing the busy counter.
      if (paused) {
        stream.resume?.();
        stream.stderr.resume?.();
      }
    }
  }

  async _doSftpOpen() {
    this._ensureOpen();
    if (!this._sftpPromise) {
      const opening = this._openChannel('sftp-open', cb => this.client.sftp(cb)).then(sftp => {
        // A subsystem channel can close while its SSH transport stays up.
        const clear = () => { if (this._sftpPromise === opening) this._sftpPromise = null; };
        sftp.once?.('close', clear);
        sftp.once?.('end', clear);
        sftp.on?.('error', clear);
        return sftp;
      });
      this._sftpPromise = opening;
      opening.catch(() => { if (this._sftpPromise === opening) this._sftpPromise = null; });
    }
    return new SftpWrapper(this, await this._sftpPromise);
  }

  sftp() {
    return this._openWithReconnect('sftp-open', () => this._doSftpOpen());
  }

  // Only an explicit subsystem refusal sticks for this transport. Transient
  // channel exhaustion/timeouts use the exec adapter until a bounded retry.
  async fs() {
    this.lastUsed = Date.now();
    await this.connect();
    this._ensureOpen();
    if (this.cfg.forceExecFs || (this._sftpUnavailable && performance.now() < this._sftpRetryAt)) {
      return new ExecFs(this);
    }
    const transport = this.client;
    try {
      const adapter = await this.sftp();
      this._sftpUnavailable = false;
      return adapter;
    } catch (err) {
      if (this._dead || (err instanceof SshError && err.stage !== 'sftp-open')) throw err;
      if (this.client === transport) {
        this._sftpUnavailable = true;
        this._sftpRetryAt = /subsystem|unsupported|not supported/i.test(err.message)
          ? Infinity : performance.now() + 30_000;
      }
      return new ExecFs(this);
    }
  }

  async dispose() { await this._close(); }
}

function sftpCall(raw, method, ...args) {
  return new Promise((resolve, reject) => {
    raw[method](...args, (err, value) => err ? reject(err) : resolve(value));
  });
}

const WRITE_CHUNK = 256 * 1024;
const WRITE_CONCURRENCY = 8;

// Each positional write has its own buffer view, even when completion is out
// of order. Keep at most 2 MiB of writes outstanding and drain them on error.
async function writeChunks(raw, handle, source, signal) {
  const pending = new Set();
  let position = 0;
  let failure;
  try {
    const chunks = source?.[Symbol.asyncIterator] ? source : [source];
    for await (const part of chunks) {
      const data = Buffer.isBuffer(part) ? part : Buffer.from(part);
      for (let i = 0; i < data.length; i += WRITE_CHUNK) {
        signal?.throwIfAborted();
        if (failure) throw failure;
        const chunk = data.subarray(i, i + WRITE_CHUNK);
        const task = sftpCall(raw, 'write', handle, chunk, 0, chunk.length, position)
          .then(written => {
            if (written !== undefined && written !== chunk.length) throw new Error('short SFTP write');
          })
          .catch(err => { failure ??= err; })
          .finally(() => pending.delete(task));
        pending.add(task);
        position += chunk.length;
        if (pending.size >= WRITE_CONCURRENCY) await Promise.race(pending);
      }
    }
  } finally {
    await Promise.all(pending);
  }
  if (failure) throw failure;
}

// Minimal SFTP wrapper over the ssh2 SFTPWrapper: readText/listDir plus raw-handle file IO.
export class SftpWrapper {
  constructor(conn, sftp) {
    this.conn = conn;
    this.sftp = sftp;
  }

  _wrap(err, stage, p) {
    return new SshError({ hostId: this.conn.hostId, stage, message: p + ': ' + err.message, cause: err });
  }

  readText(p) {
    return new Promise((resolve, reject) => {
      this.sftp.readFile(p, 'utf8', (err, data) => err ? reject(this._wrap(err, 'sftp-read', p)) : resolve(data));
    });
  }

  listDir(p) {
    return new Promise((resolve, reject) => {
      this.sftp.readdir(p, (err, list) => {
        if (err) return reject(this._wrap(err, 'sftp-readdir', p));
        resolve(list.map((e) => {
          const a = e.attrs;
          const type = typeof a.isDirectory === 'function' ? (a.isDirectory() ? 'dir' : a.isFile() ? 'file' : a.isSymbolicLink() ? 'link' : 'other') : 'other';
          return { name: e.filename, type, size: a.size, mtime: a.mtime };
        }));
      });
    });
  }

  // stat metadata; returns undefined when the target does not exist (ENOENT); other errors become SshError.
  stat(p) {
    return new Promise((resolve, reject) => {
      this.sftp.stat(p, (err, attrs) => {
        if (err) {
          if (err && (err.code === 2 || err.code === 'ENOENT')) return resolve(undefined);
          return reject(this._wrap(err, 'sftp-stat', p));
        }
        const type = typeof attrs.isDirectory === 'function'
          ? (attrs.isDirectory() ? 'directory' : attrs.isFile() ? 'file' : 'other')
          : 'other';
        resolve({ type, size: attrs.size, mtime: attrs.mtime, ...(attrs.mode === undefined ? {} : { mode: attrs.mode }) });
      });
    });
  }

  // Hint the expected file size separately from the hard byte limit. If the
  // file grows after stat, the extra byte triggers more reads up to that cap.
  // Unknown-size reads start small before filling the high-latency pipeline.
  async readBytes(p, { pipeline = 16, chunk = 256 * 1024, offset = 0, length, sizeHint, signal } = {}) {
    const limit = length ?? Infinity;
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) ||
        !Number.isSafeInteger(chunk) || chunk < 1 || !Number.isSafeInteger(pipeline) || pipeline < 1) {
      throw new RangeError('invalid SFTP read range');
    }
    signal?.throwIfAborted();
    if (!limit) return Buffer.alloc(0);
    const hinted = Number.isSafeInteger(sizeHint) && sizeHint >= 0;
    const expected = hinted ? Math.max(0, sizeHint - offset) : Infinity;
    const initial = Math.min(limit, expected === Infinity ? 64 * 1024 : expected + 1);
    const raw = this.sftp;
    let handle;
    try {
      handle = await sftpCall(raw, 'open', p, 'r');
      // Reuse a single destination for bounded reads. Never reserve an
      // arbitrarily large buffer just because a server reported a large size.
      const dest = initial <= 16 * 1024 * 1024 ? Buffer.allocUnsafe(initial) : null;
      const parts = dest ? [dest] : [];
      let next = 0;
      let end = limit;
      let failure;
      const worker = async (until) => {
        try {
          while (!failure && next < Math.min(end, until)) {
            signal?.throwIfAborted();
            const pos = next;
            // Probe EOF separately so a known short file takes one RTT.
            const len = Math.min(chunk, end - pos, until - pos, pos < expected ? expected - pos : Infinity);
            next += len;
            const buf = dest && pos < initial ? dest.subarray(pos, pos + len) : Buffer.allocUnsafe(len);
            if (!dest || pos >= initial) parts.push(buf);
            let filled = 0;
            // A short packet alone does not mean EOF. Out-of-order EOF
            // bounds the result but earlier ranges must still finish.
            while (!failure && filled < len && pos + filled < end) {
              signal?.throwIfAborted();
              const n = await sftpCall(raw, 'read', handle, buf, filled, len - filled, offset + pos + filled);
              if (!Number.isInteger(n) || n < 0 || n > len - filled) throw new Error('invalid SFTP read length');
              if (n === 0) { end = Math.min(end, pos + filled); break; }
              filled += n;
            }
          }
        } catch (error) { failure ??= error; }
      };
      const run = async until => {
        const count = Math.min(32, pipeline, Math.ceil((until - next) / chunk) + (hinted ? 1 : 0));
        await Promise.all(Array.from({ length: count }, () => worker(until)));
        if (failure) throw failure;
      };
      await run(initial);
      if (next < end) await run(limit);
      signal?.throwIfAborted();
      if (dest && end === dest.length) return dest;
      if (dest && end < dest.length) return Buffer.from(dest.subarray(0, end));
      return Buffer.concat(parts, end);
    } catch (error) {
      signal?.throwIfAborted();
      throw this._wrap(error, 'sftp-read', p);
    } finally {
      if (handle !== undefined) await sftpCall(raw, 'close', handle).catch(() => {});
    }
  }

  // A failed publish must leave the old file intact. Ordinary SFTP v3 RENAME
  // refuses an existing destination on OpenSSH. Only the POSIX extension can
  // replace it atomically. Never emulate replacement with unlink + rename.
  async writeFileAtomic(p, data, { exclusive = false, signal } = {}) {
    signal?.throwIfAborted();
    const tmp = path.posix.join(path.posix.dirname(p), '.dsh-tmp-' + randomUUID());
    const previous = await this.stat(p);
    if (exclusive && previous) throw Object.assign(new Error('destination exists'), { code: 'EEXIST' });
    const invoke = (method, ...args) => sftpCall(this.sftp, method, ...args);
    let stage = 'sftp-write';
    let owned = false;
    try {
      if (typeof this.sftp.write === 'function' && typeof this.sftp.open === 'function') {
        const handle = await invoke('open', tmp, 'wx', 0o600);
        owned = true;
        try {
          await writeChunks(this.sftp, handle, data, signal);
        } finally {
          await invoke('close', handle);
        }
      } else {
        // Compatibility for adapters exposing only writeFile.
        await invoke('writeFile', tmp, data, { flag: 'wx', mode: 0o600 });
        owned = true;
      }
      signal?.throwIfAborted();
      if (previous?.mode !== undefined) {
        await invoke('chmod', tmp, previous.mode & 0o777);
      }
      signal?.throwIfAborted();
      stage = 'sftp-rename';
      const extensions = this.sftp.extensions ?? this.sftp._extensions;
      const replace = !exclusive && extensions?.['posix-rename@openssh.com'] === '1';
      await invoke(replace ? 'ext_openssh_rename' : 'rename', tmp, p);
    } catch (error) {
      if (owned) await invoke('unlink', tmp).catch(() => {});
      signal?.throwIfAborted();
      if (exclusive && stage === 'sftp-rename' && await this.stat(p).catch(() => undefined)) {
        throw Object.assign(new Error('destination exists'), { code: 'EEXIST' });
      }
      throw this._wrap(error, stage, p);
    }
  }

  unlink(p) {
    return new Promise((resolve, reject) => {
      this.sftp.unlink(p, (err) => err ? reject(this._wrap(err, 'sftp-unlink', p)) : resolve());
    });
  }

  rmdir(p) {
    return new Promise((resolve, reject) => {
      this.sftp.rmdir(p, (err) => err ? reject(this._wrap(err, 'sftp-rmdir', p)) : resolve());
    });
  }
}

// ---------- SshPool ----------
/** Expand OpenSSH ProxyCommand tokens (%h/%p/%r/%%); ssh itself does the same for terminals. */
export function expandProxyCommand(template, { host, port, user }) {
  return String(template).replace(/%%|%[hpr]/g, (token) => {
    if (token === '%%') return '%';
    if (token === '%h') return String(host ?? '');
    if (token === '%p') return String(port ?? 22);
    return String(user ?? '');
  });
}

/** Run a local ProxyCommand and expose its stdio as the ssh2 transport. */
export function spawnProxyCommand(cfg) {
  const command = expandProxyCommand(cfg.proxyCommand, { host: cfg.host, port: cfg.port ?? 22, user: cfg.user });
  const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'ignore'] });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.on('error', (error) => stream.destroy(error));
  stream.on('close', () => { try { child.kill(); } catch { /* already gone */ } });
  return stream;
}

/** First conventional private key under ~/.ssh, in OpenSSH preference order. */
export async function defaultIdentity(home = os.homedir()) {
  for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    const candidate = path.join(home, '.ssh', name);
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // try the next conventional name
    }
  }
  return undefined;
}

// Active leases protect SFTP, background polling, exec and jump transports.
// At capacity, wait only when every connection is still in use.
const POOL_IDLE_EVICT_MS = 2_000;
const POOL_CAPACITY_WAIT_MS = 15_000;

export class SshPool {
  constructor(options = {}) {
    this.maxConnections = options.maxConnections ?? 4;
    this.idleEvictMs = options.idleEvictMs ?? POOL_IDLE_EVICT_MS;
    this.capacityWaitMs = options.capacityWaitMs ?? POOL_CAPACITY_WAIT_MS;
    this.pending = new Map(); // publish before the first await to coalesce concurrent opens
    this.testing = new Set();
    this.retired = new Set(); // changed configs drain existing operations only
    this.conns = new Map();  // hostId -> SshConn
    this.waiters = [];
    this.openingRoutes = new Set();
    this.routeWaiters = [];
    this.disposed = false;
    this.getHost = typeof options.getHost === 'function' ? options.getHost : () => undefined;
  }

  /** Build the transport factory for one host: ProxyCommand process, jump tunnel, or direct. */
  async _sock(cfg, seen, signal) {
    if (cfg.proxyCommand && !cfg.proxyJump) {
      // Same trust model as OpenSSH: the command comes from the user's own host
      // configuration and runs through /bin/sh on this machine.
      return async () => spawnProxyCommand(cfg);
    }
    if (!cfg.proxyJump) return undefined;
    const jumpCfg = this.getHost(cfg.proxyJump);
    if (!jumpCfg) throw new SshError({ hostId: cfg.id ?? '', stage: 'proxy-jump', message: 'ProxyJump host "' + cfg.proxyJump + '" is not configured' });
    const jumpConn = await this._acquire(jumpCfg, seen, signal);
    // A live tunnel depends on this connection; evicting it would cut the target
    // session mid-run, so keep it out of the capacity eviction set.
    const tunnel = async () => {
      await jumpConn.connect(); // reconnect the jump if it dropped
      try {
        return await jumpConn._openChannel('proxy-jump',
          cb => jumpConn.client.forwardOut('127.0.0.1', 0, cfg.host, cfg.port ?? 22, cb),
          { timeoutMs: cfg.connectTimeoutMs, signal });
      } catch (err) {
        throw new SshError({ hostId: cfg.id ?? '', stage: 'proxy-jump',
          message: 'tunnel through "' + cfg.proxyJump + '" failed: ' + err.message, cause: err });
      }
    };
    tunnel.jump = jumpConn;
    return tunnel;
  }

  async acquire(cfg, { signal } = {}) {
    return this._acquire(cfg, new Set(), signal);
  }

  /** A completed, keepalive-monitored session is evidence of reachability. */
  hasLiveConnection(hostId) {
    const conn = this.conns.get(hostId);
    return Boolean(!this.disposed && conn?._authenticated && conn.client && !conn.opening && !conn._dead && !conn._isClosing);
  }

  /** Idle connection eligible for eviction (oldest first); never one that is executing. */
  _idleVictim(now, minIdle = this.idleEvictMs) {
    let victim = null;
    for (const conn of this.conns.values()) {
      if (!conn || conn.opening || conn.busy > 0 || conn.leases > 0) continue;
      if (minIdle > 0 && now - (conn.lastUsed || 0) < minIdle) continue;
      if (victim === null || (conn.lastUsed || 0) < (victim.lastUsed || 0)) victim = conn;
    }
    return victim;
  }

  /** Remove a specific connection from the pool by identity and dispose it. */
  async _evictConn(conn) {
    for (const [key, value] of this.conns) {
      if (value === conn) this.conns.delete(key);
    }
    this.retired.delete(conn);
    const jump = conn.options?.sock?.jump;
    // Configuration invalidation, cancellation and a failing dial can all
    // reach cleanup. Take ownership of the one jump lease before awaiting.
    if (jump) conn.options.sock = undefined;
    if (conn && typeof conn.dispose === 'function') await conn.dispose().catch(() => {});
    if (jump) this.release(jump);
    this.release();
  }

  /** Wake one waiter when capacity changes, the caller cancels, or the deadline passes. */
  _waitForCapacity(timeoutMs, signal, queue = this.waiters) {
    return new Promise(resolve => {
      const waiter = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', waiter);
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(waiter, timeoutMs);
      queue.push(waiter);
      signal?.addEventListener('abort', waiter, { once: true });
      if (signal?.aborted) waiter();
    });
  }

  // Do not let competing routes fill every slot with leased jumps before
  // any target gets a slot. Overlapping chains count shared hops only once.
  _routeBlocked(id, chain) {
    if (!this.openingRoutes.size) return false;
    const demand = new Set(this.conns.keys());
    for (const other of this.openingRoutes) {
      if (other.has(id)) return false; // a hop of an admitted route
      for (const hop of other) demand.add(hop);
    }
    for (const hop of chain) demand.add(hop);
    return demand.size > this.maxConnections;
  }

  _releaseRoute(chain) {
    if (!this.openingRoutes.delete(chain)) return;
    for (const wake of this.routeWaiters.splice(0)) wake();
  }

  /** Make room for one more connection without blocking indefinitely. */
  async _ensureCapacity(cfg, deadline = performance.now() + this.capacityWaitMs, signal) {
    while (this.conns.size >= this.maxConnections) {
      signal?.throwIfAborted();
      if (this.disposed) throw new SshError({ hostId: cfg?.id ?? '', stage: 'pool-disposed', message: 'ssh pool is disposed' });
      // At capacity even a just-released connection is safe to reclaim.
      // Waiting for another release can stall the full timeout on an idle pool.
      const victim = this._idleVictim(Date.now(), 0);
      if (victim) return this._evictConn(victim);
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new SshError({
          hostId: cfg?.id ?? '',
          stage: 'pool-capacity',
          message: 'too many open SSH connections (max ' + this.maxConnections + '); close a session and retry',
        });
      }
      await this._waitForCapacity(remaining, signal);
    }
  }

  async _acquire(cfg, seen, signal) {
    signal?.throwIfAborted();
    const id = cfg.id ?? cfg.host;
    if (this.disposed) throw new SshError({ hostId: id, stage: 'pool-disposed', message: 'ssh pool is disposed' });
    // Check the complete chain before joining a pending dial. Concurrent roots
    // with a cycle must never end up waiting on one another's promises.
    const chain = new Set();
    for (let hop = cfg; hop; hop = hop.proxyJump && this.getHost(hop.proxyJump)) {
      const key = hop.id ?? hop.host;
      if (seen.has(key) || chain.has(key)) throw new SshError({ hostId: id, stage: 'proxy-jump', message: 'ProxyJump cycle at ' + key });
      chain.add(key);
    }
    if (chain.size > this.maxConnections) {
      throw new SshError({ hostId: id, stage: 'pool-capacity', message: 'SSH jump chain exceeds the connection limit' });
    }
    seen.add(id);
    let conn = this.pending.get(id) ?? this.conns.get(id);
    if (conn && (conn._dead || !isDeepStrictEqual(cfg, conn.cfg))) {
      this.invalidate(id);
      conn = undefined;
    }
    if (!conn) {
      conn = new SshConn({ ...cfg, ...(cfg.auth && { auth: { ...cfg.auth } }) });
      conn.options.onIdle = () => this.release();
      this.pending.set(id, conn);
      conn.queue = new AbortController();
      conn.opening = this._open(conn, seen, conn.queue.signal, chain).finally(() => {
        if (this.pending.get(id) === conn) this.pending.delete(id);
        conn.opening = null;
        conn.queue = null;
        if (!conn.leases) this.release();
      });
    }
    conn.leases++;
    conn.lastUsed = Date.now();
    try {
      await waitForShared(conn.opening ?? conn.connect(), signal);
      signal?.throwIfAborted();
      if (this.disposed || this.retired.has(conn)) {
        throw new SshError({ hostId: id, stage: 'pool-invalidated', message: 'SSH configuration changed during connection' });
      }
      return conn;
    } catch (err) {
      // A cancelled caller must not evict a useful connection or launch a
      // queued dial. Once a dial has started, it can finish for future reuse.
      if (signal?.aborted && conn.leases === 1 && this.pending.get(id) === conn && this.conns.get(id) !== conn) {
        this.pending.delete(id);
        conn.queue.abort();
      }
      this.release(conn);
      throw err;
    }
  }

  async _open(conn, seen, signal, chain) {
    const cfg = conn.cfg;
    const id = cfg.id ?? cfg.host;
    const deadline = performance.now() + this.capacityWaitMs;
    try {
      if (cfg.proxyJump) {
        while (this._routeBlocked(id, chain)) {
          signal.throwIfAborted();
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            throw new SshError({ hostId: id, stage: 'pool-capacity', message: 'timed out waiting for SSH jump capacity' });
          }
          await this._waitForCapacity(remaining, signal, this.routeWaiters);
        }
        signal.throwIfAborted();
        this.openingRoutes.add(chain);
      }
      conn.options.sock = await this._sock(cfg, seen, signal);
      signal.throwIfAborted();
      // Check and insert synchronously. Recheck after every wait, including
      // when another dial claimed an evicted slot first.
      while (this.conns.size >= this.maxConnections) await this._ensureCapacity(cfg, deadline, signal);
      if (this.disposed || this.pending.get(id) !== conn) {
        throw new SshError({ hostId: id, stage: 'pool-invalidated', message: 'SSH connection request expired' });
      }
      this.conns.set(id, conn);
      this._releaseRoute(chain);
      await conn.connect();
    } catch (error) {
      this._releaseRoute(chain);
      await this._evictConn(conn);
      throw error;
    }
  }

  release(conn) {
    if (conn) {
      conn.leases = Math.max(0, (conn.leases ?? 0) - 1);
      conn.lastUsed = Date.now();
      if (!conn.leases && this.retired.has(conn)) return this._evictConn(conn);
    }
    if (!conn || !conn.leases) this.waiters.shift()?.();
  }

  invalidate(hostId) {
    const affected = new Set([hostId]);
    const all = new Map([...this.conns, ...this.pending]);
    // A jump can itself have a jump. Retire dependants before accepting new work.
    for (const id of affected) {
      for (const [key, conn] of all) if (conn.cfg?.proxyJump === id) affected.add(key);
    }
    const closing = [];
    for (const id of affected) {
      const conn = all.get(id);
      if (!conn) continue;
      this.conns.delete(id);
      this.pending.delete(id);
      conn.queue?.abort(new SshError({ hostId: id, stage: 'pool-invalidated', message: 'SSH configuration changed' }));
      if (conn.leases) this.retired.add(conn);
      else closing.push(this._evictConn(conn));
    }
    this.release();
    return Promise.all(closing);
  }

  async testConnection(cfg) {
    if (this.disposed) return { ok: false, error: 'ssh pool is disposed' };
    const resolved = { ...cfg, connectTimeoutMs: cfg.connectTimeoutMs ?? 6_000 };
    const seen = new Set([resolved.id]);
    const conn = new SshConn(resolved);
    this.testing.add(conn);
    try {
      conn.options.sock = await this._sock(resolved, seen);
      if (this.disposed) return { ok: false, error: 'ssh pool is disposed' };
      await conn.connect();
      const r = await conn.exec('echo ok', { timeoutMs: 5_000 });
      const ok = r.code === 0;
      return ok ? { ok, banner: r.stdout.trim() } : { ok, error: 'exit ' + r.code + ': ' + r.stderr.trim() };
    } catch (err) {
      // On unknown (TOFU), return the structured fields (same as the SshError thrown by
      // verifyHostKey) so the frontend dialog can show the fingerprint and call
      // trustHostKey; mismatch stays a hard reject (no trust option).
      if (err instanceof SshError && err.isHostKeyUnknown) {
        return {
          ok: false,
          error: err.message,
          stage: HOST_KEY_UNKNOWN_STAGE,
          hostId: err.hostId,
          host: err.host,
          port: err.port,
          fingerprint: err.fingerprint,
          rawKeyBase64: err.rawKeyBase64,
          keyType: err.keyType,
        };
      }
      return { ok: false, error: err instanceof SshError ? err.message : String(err?.message ?? err) };
    } finally {
      this.testing.delete(conn);
      await conn.dispose().catch(() => {});
      if (conn.options.sock?.jump) this.release(conn.options.sock.jump);
    }
  }

  async dispose() {
    this.disposed = true;
    const connections = new Set([...this.conns.values(), ...this.retired, ...this.testing]);
    for (const [hostId, conn] of this.pending) {
      conn.queue?.abort(new SshError({ hostId, stage: 'pool-disposed', message: 'ssh pool is disposed' }));
    }
    this.pending.clear();
    this.retired.clear();
    await Promise.all([...connections].map(c => c.dispose().catch(() => {})));
    this.conns.clear();
    this.openingRoutes.clear();
    for (const w of this.waiters.splice(0)) w();
    for (const w of this.routeWaiters.splice(0)) w();
  }
}
