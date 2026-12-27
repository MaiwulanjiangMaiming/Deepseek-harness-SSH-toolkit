import { setImmediate as yieldToIO } from 'node:timers/promises';

// Share the read and any sorting only while they are in progress. The next
// request after an edit (or on a different connection) always reads afresh.
export function sharedFileQueries(prepareDirectory) {
  const active = new WeakMap();
  return function query(conn, method, path) {
    let calls = active.get(conn);
    if (!calls) active.set(conn, calls = new Map());
    const key = method + ':' + path;
    let task = calls.get(key);
    if (!task) {
      task = Promise.resolve().then(async () => {
        const value = await (await conn.fs())[method](path);
        return method === 'listDir' && prepareDirectory ? prepareDirectory(value) : value;
      }).finally(() => calls.delete(key));
      calls.set(key, task);
    }
    return task;
  };
}

// The picker and Files use different ordering rules. Keep each stable,
// yield between batches, and discard entries outside the requested page at
// every merge (they can never move back into the first N).
const BATCH = 4096;
export async function sortedDirectory(entries, compare, limit = entries.length) {
  const count = Math.max(0, Math.min(entries.length, Math.trunc(limit)));
  if (!count) return [];
  let runs = [];
  for (let start = 0; start < entries.length; start += BATCH) {
    if (start) await yieldToIO();
    const run = entries.slice(start, start + BATCH).sort(compare);
    if (run.length > count) run.length = count;
    runs.push(run);
  }
  while (runs.length > 1) {
    const next = [];
    let work = 0;
    for (let i = 0; i < runs.length; i += 2) {
      const a = runs[i], b = runs[i + 1];
      if (!b) { next.push(a); break; }
      const out = new Array(Math.min(count, a.length + b.length));
      let left = 0, right = 0;
      for (let j = 0; j < out.length; j++) {
        if (++work >= BATCH) { work = 0; await yieldToIO(); }
        out[j] = right === b.length || (left < a.length && compare(a[left], b[right]) <= 0)
          ? a[left++] : b[right++];
      }
      next.push(out);
    }
    runs = next;
  }
  return runs[0];
}
