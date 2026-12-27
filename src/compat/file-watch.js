const POLL_MS = 3000;

// Each open Files panel gets its own cancellation and one pending change.
// Identical watchers share a single poll, including during slow network I/O.
export function fileWatchers(read, versionOf) {
  const groups = new Map();
  let disposed = false;

  async function poll(group) {
    const { target, listeners } = group;
    try {
      const info = await read(target, group.controller.signal);
      if (!listeners.size) return;
      const version = versionOf(info);
      const exists = info !== undefined;
      if (group.ready && (exists !== group.exists || version !== group.version)) {
        for (const listener of listeners) listener.notify(version, exists);
      }
      Object.assign(group, { ready: true, version, exists, delay: POLL_MS });
    } catch {
      // An unreachable host is not evidence of a delete. Retain the last
      // successful version and back off until the connection recovers.
      group.delay = Math.min(group.delay * 2, 30_000);
    }
    if (listeners.size) group.timer = setTimeout(poll, group.delay, group);
  }

  async function* changes(target, signal) {
    signal?.throwIfAborted();
    if (disposed) return;
    const key = JSON.stringify([target.hostId, target.remotePath]);
    let group = groups.get(key);
    if (!group) {
      group = { target, delay: POLL_MS, listeners: new Set(), controller: new AbortController() };
      groups.set(key, group);
    }
    let pending, wake, closed = false;
    function close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', close);
      group.listeners.delete(listener);
      if (!group.listeners.size) {
        clearTimeout(group.timer);
        groups.delete(key);
        group.controller.abort();
      }
      wake?.();
    }
    const listener = {
      notify(version, exists) { pending = { version, exists }; wake?.(); },
      close,
    };
    group.listeners.add(listener);
    signal?.addEventListener('abort', close, { once: true });
    if (group.listeners.size === 1) void poll(group);
    try {
      yield { kind: 'ready' };
      while (!closed) {
        if (pending === undefined) await new Promise(resolve => { wake = resolve; });
        wake = undefined;
        if (closed) break;
        const { version, exists } = pending;
        pending = undefined;
        const absolutePath = target.localPath;
        yield { kind: 'change', change: exists ? { absolutePath, version } : { absolutePath, absent: true } };
      }
    } finally {
      close();
    }
  }

  function dispose() {
    disposed = true;
    for (const group of groups.values()) {
      for (const listener of group.listeners) listener.close();
    }
  }
  return { changes, dispose };
}
