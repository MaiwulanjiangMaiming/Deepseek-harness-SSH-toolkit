// dsh-ssh-toolkit — remote bash background jobs: pure helpers + job hooks.
// Integrates with the official jobs contract:
//   execute(run_in_background) → ctx.get('jobs').start({ run, kind:'bash', label, owner })
//     → {kind:'background', jobId}
// The three controllers (job_output/job_list/job_kill) work unchanged because
// they only see the ctx.jobs registry.
//
// Two hard constraints that must hold:
//   ① A background command must be a single async command with cd embedded in
//      bash -c (a chained background command would hang):
//        setsid bash -c 'cd <cwd> && ( <cmd> ); ec=$?; printf "%s\n" "$ec" > <status>'
//          ><log> 2>&1 </dev/null & echo $!
//   ② Kill must cover the whole process tree (bash starts under setsid, so the
//      background bash is the leader of its own session/process group and its PID
//      equals its pgid):
//        kill -TERM -- -<pid> 2>/dev/null; pkill -TERM -P <pid> 2>/dev/null; true
//
// Each composed command is a single exec (sent over the ssh2 channel; no
// persistent channel needed). Redirecting the background process to a log file
// lets it outlive the channel. Output is collected by incrementally reading the
// log file with a cursor (equivalent to job_output); done polls the status file
// plus process-alive probes to derive the final state.
//
// DSH 0.4 consumes log deltas via handle.append. Older registries call job.readOutput()
// without awaiting it (dsh-jobs-local/lib/index.js L190) and returns its value
// directly as the job_output text field, which must be a string (lossless JSON).
// So readOutput must return a string synchronously (a Promise would make
// job_output report `value is not lossless JSON`). The official bash reads a
// process-local in-memory buffer synchronously (dsh-tool-bash/lib/index.js L423 /
// renderProcessRead); here the log lives in a remote file and can only be fetched
// over async SFTP, so the done loop asynchronously refreshes a local buffered copy
// and readOutput synchronously advances a cursor over it. job_output is poll-based:
// each call moves the cursor forward and the next call returns the delta.
//
// run() returns exactly {cancel, done, readOutput} per the official contract
// (dsh-tool-bash/lib/index.js L418-425). _meta/_state/_spawned/_refresh are only
// for tests/ops introspection and are mounted as non-enumerable properties, so
// they never enter registry records or serialization. The done resolution shape
// per-field matches the official ProcessOutcome (dsh-tool-bash/lib/index.js
// L21-30): completed → {status:'completed', detail:'exit code: N'}; killed →
// {status:'killed', detail:'signal: TERM'}.
import { StringDecoder } from 'node:string_decoder';
import { SshError, shellQuoteSingle } from './ssh/pool.js';

// Default poll interval (ms), overridable via config.remoteJobPollMs.
export const DEFAULT_POLL_MS = 400;

export function defaultRemoteJobDir(hostId) {
  return '/tmp/dsh-ssh-jobs-' + (hostId || 'host');
}

// Random token: makes log/status file names unique per host. It is independent of
// the registry-generated jobId (jobs.start only assigns an id after run(), so no id
// is available inside run(); our own token is used as the file suffix).
function token() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

// ── Pure command assembly (unit-testable) ─────────────────────────────────────
// Background start command: setsid starts the process in its own session/process
// group; the whole thing is a single command (no outer && chain) with cd embedded
// inside bash -c.
export function buildSpawnCommand({ cmd, cwd, logPath, statusPath, setsid = true }) {
  const inner = 'cd ' + shellQuoteSingle(cwd) + ' && bash -c ' + shellQuoteSingle(cmd)
    + '; ec=$?; printf "%s\\n" "$ec" > ' + shellQuoteSingle(statusPath);
  const start = 'bash -c ' + shellQuoteSingle(inner) + ' >' + shellQuoteSingle(logPath) + ' 2>&1 </dev/null & echo $!';
  // macOS has no setsid executable. Noninteractive bash job control gives
  // the background command a separate process group with $! as its leader.
  return 'umask 077; ' + (setsid ? 'setsid ' + start : 'bash -c ' + shellQuoteSingle('set -m || exit 1; ' + start));
}

// Process-tree kill command: the background bash is the setsid group leader, so
// PID==pgid — a negative PID kills the whole group; descendants are then killed recursively.
export function buildKillTreeCommand(pid) {
  return 'kill -TERM -- -' + pid + ' 2>/dev/null; pkill -TERM -P ' + pid + ' 2>/dev/null; true';
}

// Process-alive probe (used by the done loop to decide termination).
export function buildAliveProbeCommand(pid) {
  return 'kill -0 ' + pid + ' 2>/dev/null && echo ALIVE || echo DEAD';
}

// Parse the "$!" PID from the spawn command's stdout (strips whitespace/trailing).
export function parseSpawnPid(text) {
  const m = /^\s*(\d+)\s*$/.exec(String(text || '').trim());
  const pid = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

// ── Runtime job hooks ────────────────────────────────────────────────────────
// Called inside jobs.start's run() (must return hooks synchronously; the actual
// spawn is async). conn: an acquired SshConn; kind: the kind used for registration
// (official bash uses 'bash').
// Returns { cancel, done, readOutput }; startup info (_meta/_state) is attached for tests.
export function createRemoteBashJobHooks({ conn, cmd, cwd, hostId, jobDir, pollMs, onOutput }) {
  const t = token();
  const logPath = jobDir + '/' + t + '.log';
  const statusPath = jobDir + '/' + t + '.status';
  const interval = pollMs ?? DEFAULT_POLL_MS;
  const state = { cancelled: false, pid: null };

  const spawned = (async () => {
    // Ensure the remote jobDir exists first (mkdir -p, idempotent). Real service
    // startRemoteBackground uses defaultRemoteJobDir(hostId) as jobDir but never mkdirs
    // it — if the directory is missing, the spawn's >log redirect fails to open, the
    // background process dies immediately, no log/status/side-effect files land on
    // disk, and the done poll sees !alive && ec===null, misreporting 'completed exit
    // code: 0' (an instant, side-effect-free success). Pre-creating the directory
    // with a single foreground exec avoids that; failure throws.
    const init = await conn.exec('umask 077 && mkdir -p ' + shellQuoteSingle(jobDir)
      + ' && (command -v setsid >/dev/null || echo NO_SETSID)', { timeoutMs: 15_000 });
    if (init.code !== 0) throw new SshError({ hostId, stage: 'spawn', message: 'cannot create remote job directory' });
    const spawnCmd = buildSpawnCommand({ cmd, cwd, logPath, statusPath, setsid: !init.stdout.includes('NO_SETSID') });
    const r = await conn.exec(spawnCmd, { timeoutMs: 15_000 });
    if (r.code !== 0) throw new SshError({ hostId, stage: 'spawn', message: 'background spawn channel closed unexpectedly' });
    const pid = parseSpawnPid(r.stdout);
    if (pid === null) {
      throw new SshError({ hostId, stage: 'spawn', message: 'could not parse background pid from output ' + JSON.stringify(r.stdout) });
    }
    state.pid = pid;
    return pid;
  })();
  // Startup failure is left to done (the registry force-fails the record on done
  // rejection); swallow it here to avoid an unhandled rejection.
  spawned.catch(() => {});

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function probeProcess() {
    // One round trip for PID and exit status. Check the PID first: if it
    // has exited normally the status write has already happened.
    const file = shellQuoteSingle(statusPath);
    const cmd = buildAliveProbeCommand(state.pid)
      + '; if test -f ' + file + '; then head -c 64 ' + file + '; else echo PENDING; fi';
    const r = await conn.exec(cmd, { timeoutMs: 10_000, maxStdoutBytes: 4096 });
    const result = /^(ALIVE|DEAD)\r?\n(PENDING|\d+)$/.exec(r.stdout.trim());
    if (result) return { alive: result[1] === 'ALIVE', ec: result[2] === 'PENDING' ? null : Number(result[2]) };
    // Compatibility with shells/adapters that only report liveness.
    return { alive: /ALIVE/.test(r.stdout), ec: state.cancelled ? null : await readStatusFile() };
  }

  async function readStatusFile() {
    if (state.pid === null) await spawned;
    try {
      const fs = await conn.fs();
      const bytes = await fs.readBytes(statusPath, { length: 64 });
      const n = parseInt(String(bytes).trim(), 10);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  }

  // The job log grows while it is polled; reading it whole every tick is O(n²)
  // traffic for a chatty job. Track the remote size and append only new bytes,
  // keeping a bounded tail (older lines were already returned to the UI).
  const MAX_LOG_BYTES = 4 * 1024 * 1024;
  let logSize = 0;
  let logRefresh = null;
  let decoder = new StringDecoder('utf8');
  let chunks = [], first = 0, pendingBytes = 0, finished = false;
  function resetBuffer() {
    chunks = [];
    first = pendingBytes = 0;
    decoder = new StringDecoder('utf8');
  }
  function append(bytes) {
    if (!bytes.length) return;
    chunks.push(bytes);
    pendingBytes += bytes.length;
    if (pendingBytes <= MAX_LOG_BYTES) return;
    decoder = new StringDecoder('utf8');
    while (pendingBytes > MAX_LOG_BYTES) {
      const part = chunks[first];
      const drop = Math.min(part.length, pendingBytes - MAX_LOG_BYTES);
      if (drop === part.length) chunks[first++] = null;
      else chunks[first] = part.subarray(drop);
      pendingBytes -= drop;
    }
    if (first > 256 && first * 2 > chunks.length) { chunks.splice(0, first); first = 0; }
  }
  function refreshLogBuffer() {
    // The done loop and the _refresh test hook can race; share one read or the
    // same bytes are appended twice.
    if (logRefresh !== null) return logRefresh;
    logRefresh = readLogDelta().finally(() => { logRefresh = null; });
    return logRefresh;
  }
  async function readLogDelta() {
    try {
      const fs = await conn.fs();
      if (typeof fs.stat !== 'function') {
        // Older adapters have no range API. Retain only the unread tail.
        const bytes = await fs.readBytes(logPath);
        if (bytes.length < logSize || bytes.length - logSize > MAX_LOG_BYTES) {
          logSize = Math.max(0, bytes.length - MAX_LOG_BYTES);
          resetBuffer();
        }
        append(Buffer.from(bytes.subarray(logSize)));
        logSize = bytes.length;
        return;
      }
      const info = await fs.stat(logPath);
      if (typeof info?.size !== 'number') return;
      const size = info.size;
      if (size === logSize) return;
      if (size < logSize) { // truncated/rotated: start over
        logSize = 0;
        resetBuffer();
      }
      let start = logSize;
      if (size - start > MAX_LOG_BYTES) {
        start = size - MAX_LOG_BYTES; // huge burst: keep only the fresh tail
        resetBuffer();
      }
      const bytes = await fs.readBytes(logPath, { offset: start, length: size - start, sizeHint: size });
      append(bytes);
      logSize = start + bytes.length;
    } catch {
      /* pull failed (file not ready/deleted): keep the previous buffer */
    }
  }

  // The host expects synchronous deltas. Decode only unread bytes, carrying
  // incomplete UTF-8 sequences across polls, then release the consumed data.
  const readOutput = () => {
    const text = [];
    for (let i = first; i < chunks.length; i++) text.push(decoder.write(chunks[i]));
    if (finished) text.push(decoder.end());
    chunks = [];
    first = pendingBytes = 0;
    return text.join('');
  };

  // Push hosts own their output ring. Only drain the local cursor when a
  // producer callback exists, so legacy job_output still sees every delta.
  function publishOutput() {
    if (!onOutput) return;
    const delta = readOutput();
    if (delta) onOutput(delta);
  }

  // done: poll until terminated. cancel sets state.cancelled and sends the kill-tree
  // command; cancelled → killed.
  const done = (async () => {
    await spawned; // startup failure throws here → the registry records the job as failed
    for (;;) {
      const [, { alive, ec }] = await Promise.all([refreshLogBuffer(), probeProcess()]);
      publishOutput();
      let status = null;
      if (state.cancelled) {
        if (!alive) status = { status: 'killed', detail: 'signal: TERM' };
      } else {
        if (!alive && ec === null) {
          // Process exited without ever writing the status file (ec=null) = it never ran
          // the trailing printf = spawn/startup failed. This must not be flattened to
          // 'completed exit code: 0', which would fake an instant side-effect-free success.
          status = { status: 'failed', detail: 'background process exited before reporting an exit status (' + statusPath + '); spawn/startup failed' };
        } else if (!alive || ec !== null) {
          status = { status: 'completed', detail: 'exit code: ' + ec };
          if (onOutput) status.exitCode = ec;
        }
      }
      if (status !== null) {
        await refreshLogBuffer(); // final sync before terminating (grab the full output)
        finished = true;
        publishOutput();
        // Best-effort cleanup of log/status files (job is done); failures are silent.
        const fs = await conn.fs().catch(() => null);
        if (fs) {
          await Promise.allSettled([fs.unlink(statusPath), fs.unlink(logPath)]);
        }
        return status;
      }
      await sleep(interval);
    }
  })();
  done.catch(() => {});

  const hooks = {
    cancel() {
      state.cancelled = true;
      const fire = (pid) => conn.exec(buildKillTreeCommand(pid), { timeoutMs: 10_000 }).catch(() => {});
      if (state.pid !== null) fire(state.pid);
      else spawned.then(fire).catch(() => {});
    },
    done,
    readOutput,
  };
  // Introspection/test fields are non-enumerable so they never appear in registry
  // records, snapshots, or any serialization (invisible to Object.keys/JSON/spread).
  for (const [key, value] of [
    ['_meta', { jobDirText: jobDir, logPath, statusPath }],
    ['_state', state],
    ['_spawned', spawned],
    ['_refresh', refreshLogBuffer],
  ]) {
    Object.defineProperty(hooks, key, { value, enumerable: false, configurable: true });
  }
  return hooks;
}
