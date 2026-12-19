import { randomUUID } from 'node:crypto';

const REPO = 'MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit';
const PACKAGE = 'dsh-ssh-toolkit';
const API = 'https://api.github.com/repos/' + REPO;
const RELEASES = 'https://github.com/' + REPO + '/releases';
const SUCCESS_TTL = 6 * 60 * 60 * 1000;
const FAILURE_TTL = 10 * 60 * 1000;
const COMMIT = /^[0-9a-f]{40}$/;

/** Parse "1.2.3" or "v1.2.3" into [major, minor, patch]; null for anything else (rc/, nightly, etc.). */
export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Semver ordering for parseSemver tuples: negative when a < b, 0 when equal, positive when a > b. */
export function compareSemver(a, b) {
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Highest stable semver tag in a GitHub tags payload.
 * @param tags - API payload: [{ name: 'v1.2.3' }, ...] (strings also accepted).
 * @returns { tag, version, semver } | null when the repo has no stable tag yet.
 */
export function latestVersionTag(tags) {
  if (!Array.isArray(tags)) return null;
  let best = null;
  for (const entry of tags) {
    const raw = typeof entry === 'string' ? entry : entry && typeof entry.name === 'string' ? entry.name : '';
    const semver = parseSemver(raw);
    if (!semver) continue;
    if (best === null || compareSemver(semver, best.semver) > 0) {
      const name = raw.trim();
      best = { tag: name, version: name.replace(/^v/, ''), semver };
    }
  }
  return best;
}

// Only manage this package's own GitHub installs. Never pass a URL, ref or
// command supplied by the client to the package manager.
function ownRef(source) {
  if (typeof source !== 'string') return null;
  const [origin, ref, extra] = source.split('#');
  if (extra !== undefined || !ref) return null;
  const repo = origin.replace(/^(?:github:|(?:git\+)?https:\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com\/|git@github\.com:)/i, '')
    .replace(/\.git$/i, '');
  return repo.toLowerCase() === REPO.toLowerCase() ? ref : null;
}

async function installed(manager) {
  const bundles = await manager.listBundles({ names: [PACKAGE] });
  return bundles.find(b => b.name === PACKAGE);
}

function matches(bundle, version, ref) {
  return bundle?.installed === true && bundle.availability === 'profile' && !bundle.official &&
    !bundle.readOnlyReason && bundle.version === version && ownRef(bundle.source) === ref;
}

function apply(manager, ref, version, enabled) {
  return manager.installBundle('github:' + REPO + '#' + ref, {
    enabled, expected: { name: PACKAGE, version },
  });
}

function succeeded(result) {
  return result?.application === 'applied' || result?.application === 'restart-required';
}

// Use installBundle's in-place Git path. A tag-based installation isn't
// eligible for updateBundle, and removing a running plugin first can strand
// the user offline. DSH owns profile locks, compatibility and script approvals.
async function replace(manager, current, next, sha) {
  const before = await installed(manager);
  const ref = ownRef(before?.source);
  if (matches(before, next, sha)) return 'restart';
  if (!ref || !(COMMIT.test(ref) || ref === 'v' + current) || !matches(before, current, ref)) return 'manual';
  const enabled = before.enabled !== false;
  let result;
  try {
    result = await apply(manager, sha, next, enabled);
  } catch {
    // A dropped response can also mean the operation changed disk state.
  }
  const after = await installed(manager);
  if (succeeded(result) && matches(after, next, sha)) {
    return result.application === 'applied' ? 'applied' : 'restart';
  }
  if (matches(after, current, ref)) {
    if (result?.error?.code === 'incompatible-version') return 'incompatible';
    if (result?.pendingBuilds?.length) return 'approval';
    return 'unchanged';
  }
  // An activation error can occur after pnpm succeeds. Restore only a copy we
  // just installed, never overwrite an unrelated change in another window.
  const missing = after?.availability === 'missing' && after.installed &&
    !after.official && !after.readOnlyReason && [ref, sha].includes(ownRef(after.source));
  if (!missing && !matches(after, next, sha)) return 'verify';
  try {
    const rollback = await apply(manager, ref, current, enabled);
    if (succeeded(rollback) && matches(await installed(manager), current, ref)) return 'restored';
  } catch { /* The UI must not report a successful restore on a broken RPC. */ }
  return 'restoreFailed';
}

export class PluginUpdates {
  constructor(host) {
    this.host = host;
    this.manager = null;
    this.result = null;
    this.probe = null;
    this.operation = null;
  }

  async github(path) {
    const response = await this.host.fetchImpl(API + path, {
      redirect: 'error',
      headers: { accept: 'application/vnd.github+json', 'user-agent': PACKAGE + '/' + this.host.version },
      signal: AbortSignal.timeout(10000),
    });
    if (!response?.ok) throw new Error('Release unavailable');
    return response.json();
  }

  async latest() {
    const release = await this.github('/releases/latest');
    const tag = release.tag_name;
    const version = parseSemver(tag);
    if (release.draft !== false || release.prerelease !== false || !version?.every(Number.isSafeInteger) ||
        tag !== 'v' + version.join('.')) throw new Error('Invalid release');
    const current = this.host.version;
    const updateAvailable = compareSemver(version, parseSemver(current)) > 0;
    const result = {
      current, latest: version.join('.'), tag, url: RELEASES + '/tag/' + tag,
      updateAvailable, checkedAt: Date.now(), error: null,
    };
    if (updateAvailable) {
      const { sha } = await this.github('/commits/refs/tags/' + tag);
      if (typeof sha !== 'string' || !COMMIT.test(sha)) throw new Error('Invalid release commit');
      result.sha = sha;
      result.notes = typeof release.body === 'string' ? release.body.slice(0, 16000) : '';
    }
    return result;
  }

  async check(force = false) {
    const previous = this.result;
    if (this.operation || ['applied', 'restart'].includes(previous?.status)) return previous;
    if (this.probe) return this.probe;
    const ttl = previous?.error ? FAILURE_TTL : SUCCESS_TTL;
    if (!force && previous && Date.now() - previous.checkedAt < ttl) return previous;
    this.probe = this.latest().then(info => {
      if (info.updateAvailable) info.ticket = randomUUID();
      return info;
    }).catch(() => ({
      current: this.host.version, latest: null, tag: null, url: null,
      updateAvailable: false, checkedAt: Date.now(), error: 'unreachable',
    })).then(info => {
      this.result = info;
      this.probe = null;
      return info;
    });
    return this.probe;
  }

  // Reply immediately and let the UI poll checkUpdate. A slow npm operation
  // must not depend on an open settings page or on the HTTP request timeout.
  start(ticket) {
    const info = this.result;
    if (this.operation) return info;
    if (this.probe || !info?.updateAvailable || typeof ticket !== 'string' || info.ticket !== ticket ||
        Date.now() - info.checkedAt >= SUCCESS_TTL) {
      return { current: this.host.version, status: 'stale' };
    }
    this.result = { ...info, ticket: null, status: 'installing' };
    this.operation = this.run(info).catch(() => 'verify').then(status => {
      this.result = { ...this.result, status };
      this.operation = null;
    });
    return this.result;
  }

  async run(info) {
    const manager = this.manager;
    if (!manager?.listBundles || !manager?.installBundle) return 'manual';
    try {
      const fresh = await this.latest();
      if (fresh.sha !== info.sha || fresh.tag !== info.tag || fresh.notes !== info.notes) return 'stale';
      const file = await this.github('/contents/package.json?ref=' + fresh.sha);
      if (file.encoding !== 'base64' || typeof file.content !== 'string') return 'invalid';
      const manifest = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
      if (manifest.name !== PACKAGE || manifest.version !== info.latest ||
          manifest.dsh?.bundle?.patch !== './cordis.patch.yml') return 'invalid';
    } catch { return 'unreachable'; }
    if (this.manager !== manager) return 'manual';
    return replace(manager, info.current, info.latest, info.sha);
  }
}
