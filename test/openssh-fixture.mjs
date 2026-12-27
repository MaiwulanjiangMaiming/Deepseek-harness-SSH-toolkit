// Local ssh2 protocol peer. No TCP listener, credentials or SSH configuration.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { SftpWrapper } from '../src/ssh/pool.js';

export const executable = ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server',
  '/usr/libexec/openssh/sftp-server'].find(p => existsSync(p));

export async function withOpenSftp(run, latencyMs = 0) {
  const { SFTP } = createRequire(import.meta.url)('ssh2/lib/protocol/SFTP.js');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sftp-'));
  const proc = spawn(executable, ['-u', '022'], { cwd: dir, timeout: 30000 });
  const closed = once(proc, 'close');
  try {
    const raw = new SFTP({ _protocol: {
      _remoteIdentRaw: 'SSH-2.0-OpenSSH_9.9',
      channelData: (_, buf) => proc.stdin.write(buf),
      channelClose: () => proc.stdin.end(),
    } }, { type: 'session', incoming: {}, outgoing: { id: 0, state: 'open', window: 1 << 28, packetSize: 32768 } });
    proc.stdout.on('data', chunk => {
      if (latencyMs) setTimeout(() => raw.push(chunk), latencyMs);
      else raw.push(chunk);
    });
    proc.stderr.resume();
    const ready = once(raw, 'ready');
    raw._init();
    await Promise.race([ready, closed.then(() => { throw new Error('sftp-server exited early'); })]);
    return await run({ dir, raw, fs: new SftpWrapper({ hostId: 'test' }, raw) });
  } finally {
    proc.stdin.end();
    await closed.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}
