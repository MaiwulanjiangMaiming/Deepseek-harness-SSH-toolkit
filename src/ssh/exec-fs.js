// dsh-ssh-toolkit — binary exec channel file-access fallback layer.
// When the remote sshd has the SFTP subsystem disabled, every ssh2 SFTP file
// operation (the sftp-backed parts of read/write/edit/read_image/glob/grep, and
// remote-jobs log pulls) would fail. This layer implements minimal file-access
// semantics aligned with SftpWrapper using only what sshd always provides — the
// exec channel plus shell/coreutils (test/stat/find/mkdir/mv/rm, base64/dd) —
// keeping the remote install-free.
//
// Semantics aligned with SftpWrapper (see ssh-core.js) so upper layers can swap
// fs() without changing logic:
//   stat(path)   -> undefined (missing) | { type:'file'|'directory'|'other', size, mtime }
//   readBytes(path) -> Buffer (throws SshError when missing); binary-safe, large
//                      files chunked (dd iflag=skip_bytes,count_bytes)
//   readText(path)  -> string
//   writeFileAtomic(path, data) -> void (streamed temp write + mv -f atomic
//                                   publish; temp cleaned up on failure)
//   listDir(path) -> [{ name, type:'dir'|'file'|'link'|'other', size, mtime }]
//   unlink / rmdir / mkdir / rename
//
// Parsing is locale-independent throughout: stat uses test -d/-f + stat -c
// '%s'/'%Y' (machine-readable, no human ls parsing); readdir uses find -printf;
// use binary channel I/O, or base64 chunks on older exec-only adapters.
//
// Documented limitations: readdir splits each line by '\t', so names containing
// tabs/newlines are skipped (rare); the chunk size bounds stdout/memory of a
// single exec.

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { SshError, shellQuoteSingle } from './pool.js';

const DEFAULT_TIMEOUT_MS = 30_000;
// Read chunk (source bytes): the command is tiny and base64 returns on stdout,
// bounded only by the exec buffer, so a large value is fine.
export const DEFAULT_READ_CHUNK_BYTES = 256 * 1024;
// Only older adapters need to send base64 chunks in the command line.
// Keep them well below the shell's argument length limit.
export const DEFAULT_WRITE_CHUNK_BYTES = 48 * 1024;

export class ExecFs {
  constructor(conn, opts = {}) {
    this.conn = conn;
    this.kind = 'exec'; // explicit marker: exec fallback mode (for tests/ops introspection)
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.readChunkBytes = opts.readChunkBytes ?? opts.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES;
    this.writeChunkBytes = opts.writeChunkBytes ?? DEFAULT_WRITE_CHUNK_BYTES;
    this.stagePrefix = opts.stagePrefix ?? 'execfs';
  }

  _err(stage, hint, message) {
    return new SshError({
      hostId: this.conn.hostId,
      stage: this.stagePrefix + '-' + stage,
      message: (hint ? hint + ': ' : '') + message,
    });
  }

  // Run one remote command and judge failure; a non-zero exit throws SshError (stage execfs-<stage>).
  async _exec(cmd, stage, hint) {
    const r = await this.conn.exec(cmd, { timeoutMs: this.timeoutMs });
    if (r.code !== 0) {
      const tail = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join('\n');
      throw this._err(stage, hint, 'exit ' + r.code + (tail ? ': ' + tail : ''));
    }
    return r;
  }

  // Cache per SSH connection, not per fs() wrapper.
  async _bsd() {
    this.conn.fsPlatform ??= this._exec('uname -s', 'platform', '').then(r => r.stdout.trim(), err => {
      this.conn.fsPlatform = undefined;
      throw err;
    });
    return (await this.conn.fsPlatform) === 'Darwin';
  }

  // Existence + type + size + mtime, all machine-readable (test/stat -c), no human output parsing.
  // Missing -> undefined; present -> { type, size, mtime }.
  async stat(p) {
    const q = shellQuoteSingle(p);
    const metadata = await this._bsd()
      ? "stat -L -f '%z%n%m%n%Lp' "
      : "stat -L -c '%s\n%Y\n%a' ";
    const cmd = '( test -e ' + q + ' || { printf "MISSING\n"; exit 0; };'
      + ' if test -d ' + q + '; then printf "DIR\n";'
      + ' elif test -f ' + q + '; then printf "FILE\n";'
      + ' else printf "OTHER\n"; fi;'
      + ' ' + metadata + q + ' )';
    const r = await this._exec(cmd, 'stat', p);
    const lines = r.stdout.split('\n');
    if (lines[0] === 'MISSING') return undefined;
    const type = lines[0] === 'DIR' ? 'directory' : lines[0] === 'FILE' ? 'file' : 'other';
    const size = Number(lines[1]);
    const mtime = Number(lines[2]);
    return {
      type,
      mode: /^[0-7]+$/.test(lines[3]) ? parseInt(lines[3], 8) : undefined,
      size: Number.isFinite(size) ? size : undefined,
      mtime: Number.isFinite(mtime) ? mtime : undefined,
    };
  }

  async exists(p) {
    return (await this.stat(p)) !== undefined;
  }

  // Use bounded binary stdout directly on ssh2. Legacy adapters only
  // return strings and therefore need the base64 transport.
  async readBytes(p, opts = {}) {
    opts.signal?.throwIfAborted();
    const st = await this.stat(p);
    if (st === undefined) throw this._err('read', p, 'no such file');
    const binary = typeof this.conn.execBytes === 'function';
    const chunk = opts.chunkBytes ?? (binary ? 4 * 1024 * 1024 : this.readChunkBytes);
    if (!Number.isSafeInteger(chunk) || chunk <= 0) throw new RangeError('invalid exec read chunk');
    const total = st.size ?? 0;
    const start = Math.max(0, Number(opts.offset) || 0);
    const end = opts.length === undefined ? total : Math.min(total, start + Math.max(0, Number(opts.length) || 0));
    const bsd = await this._bsd();
    const out = [];
    for (let off = start; off < end; off += chunk) {
      const n = Math.min(chunk, end - off);
      opts.signal?.throwIfAborted();
      const cmd = bsd
        ? 'tail -c +' + (off + 1) + ' ' + shellQuoteSingle(p) + ' | head -c ' + n
        : 'dd if=' + shellQuoteSingle(p)
        + ' iflag=skip_bytes,count_bytes bs=131072 skip=' + off + ' count=' + n + ' 2>/dev/null';
      const r = binary
        ? await this.conn.execBytes(cmd, { signal: opts.signal, timeoutMs: this.timeoutMs, maxStdoutBytes: n + 4096 })
        : await this._exec(cmd + (bsd ? ' | base64' : ' | base64 -w0'), 'read', p);
      if (r.code !== 0) throw this._err('read', p, 'exit ' + r.code);
      const bytes = binary ? r.stdout : Buffer.from(r.stdout.trim(), 'base64');
      if (bytes.length !== n) throw this._err('read', p, 'short read or file changed');
      out.push(bytes);
    }
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }

  async readText(p) {
    return (await this.readBytes(p)).toString('utf8');
  }

  // One binary stdin stream avoids an exec round-trip per 48 KiB, and
  // keeps file contents out of the remote command line. Publish only after
  // EOF, a clean exit and an exact byte count.
  async writeFileAtomic(p, data, { exclusive = false, signal } = {}) {
    signal?.throwIfAborted();
    const previous = await this.stat(p);
    const exists = () => Object.assign(new Error('destination exists'), { code: 'EEXIST' });
    if (exclusive && previous) throw exists();
    if (previous && previous.type !== 'file') throw this._err('write', p, 'not a file');
    const tmp = posix.join(posix.dirname(p), '.dsh-tmp-' + randomUUID());
    const temp = shellQuoteSingle(tmp);
    const target = shellQuoteSingle(p);
    await this._exec('umask 077 && set -C && : > ' + temp, 'write', tmp);
    try {
      signal?.throwIfAborted();
      const source = data?.[Symbol.asyncIterator] ? data : [data];
      if (typeof this.conn.execInput === 'function') {
        let total = 0;
        async function* chunks() {
          for await (const part of source) {
            const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
            for (let i = 0; i < buf.length; i += 256 * 1024) {
              signal?.throwIfAborted();
              const piece = buf.subarray(i, i + 256 * 1024);
              total += piece.length;
              yield piece;
            }
          }
        }
        const result = await this.conn.execInput('cat >> ' + temp + ' && wc -c < ' + temp, chunks(),
          { timeoutMs: this.timeoutMs, maxStdoutBytes: 4096, signal });
        if (result.code !== 0 || result.stdout.trim() !== String(total)) throw this._err('write', p, 'incomplete upload');
      } else {
        const decode = await this._bsd() ? 'base64 -D' : 'base64 -d';
        for await (const part of source) {
          const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
          for (let i = 0; i < buf.length; i += this.writeChunkBytes) {
            signal?.throwIfAborted();
            const piece = buf.subarray(i, i + this.writeChunkBytes).toString('base64');
            await this._exec("printf '%s' " + shellQuoteSingle(piece) + ' | ' + decode + ' >> ' + temp, 'write', tmp);
          }
        }
      }
      signal?.throwIfAborted();
      if (previous?.mode !== undefined) {
        await this._exec('chmod ' + (previous.mode & 0o777).toString(8) + ' ' + temp, 'chmod', tmp);
      }
      signal?.throwIfAborted();
      if (exclusive) {
        // link creates the destination only if it does not already exist.
        try { await this._exec('test ! -d ' + target + ' && ln ' + temp + ' ' + target, 'link', p); }
        catch (err) { if (await this.exists(p)) throw exists(); throw err; }
      } else {
        await this._exec('mv -f ' + temp + ' ' + target, 'rename', p);
        return;
      }
    } catch (err) {
      await this.unlink(tmp).catch(() => {});
      throw err;
    }
    await this.unlink(tmp).catch(() => {});
  }

  async rename(from, to) {
    await this._exec('mv -f ' + shellQuoteSingle(from) + ' ' + shellQuoteSingle(to), 'rename', from + ' -> ' + to);
  }

  async mkdir(p) {
    await this._exec('mkdir -p ' + shellQuoteSingle(p), 'mkdir', p);
  }

  // rm -f: a missing target does not throw (slightly different from sftp.unlink; every call
  // site already catches or tolerates a missing file).
  async unlink(p) {
    await this._exec('rm -f ' + shellQuoteSingle(p), 'unlink', p);
  }

  async rmdir(p) {
    await this._exec('rmdir ' + shellQuoteSingle(p), 'rmdir', p);
  }

  // List directory: find -printf machine-readable (type/size/mtime/name separated by '\t');
  // ordering matches upper-layer remote.js (which sorts: directories first, then name).
  async listDir(p) {
    const cmd = await this._bsd()
      ? 'find ' + shellQuoteSingle(p) + " -mindepth 1 -maxdepth 1 -exec stat -f '%HT\t%z\t%m\t%N' {} +"
      : 'find ' + shellQuoteSingle(p)
      + " -mindepth 1 -maxdepth 1 -printf '%y\t%s\t%T@\t%f\n' 2>/dev/null";
    const r = await this._exec(cmd, 'readdir', p);
    const entries = [];
    for (const line of r.stdout.split('\n')) {
      if (!line) continue;
      const idx1 = line.indexOf('\t');
      if (idx1 < 0) continue;
      const y = line.slice(0, idx1);
      const rest = line.slice(idx1 + 1);
      const idx2 = rest.indexOf('\t');
      const idx3 = rest.indexOf('\t', idx2 + 1);
      if (idx2 < 0 || idx3 < 0) continue; // missing columns (extreme names) -> drop the line (documented limitation)
      const sizeStr = rest.slice(0, idx2);
      const mtimeStr = rest.slice(idx2 + 1, idx3);
      const name = posix.basename(rest.slice(idx3 + 1));
      const type = ({ d: 'dir', Directory: 'dir', f: 'file', 'Regular File': 'file', l: 'link', 'Symbolic Link': 'link' })[y] ?? 'other';
      const mtime = Number(mtimeStr);
      entries.push({ name, type, size: Number(sizeStr), mtime: Number.isFinite(mtime) ? Math.trunc(mtime) : undefined });
    }
    return entries;
  }
}
