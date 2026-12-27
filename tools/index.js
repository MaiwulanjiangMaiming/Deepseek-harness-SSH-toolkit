// dsh-ssh-toolkit — remote same-named tools: bash / read / write / edit / read_image plus cwd routing;
// glob / grep are also defined here, so seven same-named tools in total.
// Exports registerRoutedTools (the registration entry reused by the agent/created hook) and apply(ctx)
// (the local-delegation registration helper, used only by tests and verify scripts).
//
// Routing: the current DSH working directory is an SSH placeholder and no native host is bound → remote
// (SSH); otherwise local → delegate to the host's globally registered same-named tool via
// its original scoped definition captured before shadowing the registry. The official tool
// packages (dsh-tool-bash/dsh-tool-fs) do not export a reusable execute function (only
// Config/apply/inject/name), but they are already globally registered in the host composition
// (@deepseek-ai/dsh-base/cordis.patch.yml) — we reuse their registered definitions.
//
// Remote branches:
//   bash       → ctx.sshPool.acquire(hostCfg) → conn.exec(cmd, {cwd, timeoutMs}) → official-shaped ShellRunResult
//   read       → sftp.stat + readText (size-capped) → local buildWindow → official-shaped {path,offset,lines,totalLines}
//   write      → sftp.writeFileAtomic (temp file + rename) → official-shaped {path,operation,before,after}
//   edit       → sftp readText → local applyLiteralEdit semantics → writeFileAtomic write-back (single round trip)
//   read_image → sftp.readBytes (capped) → ctx.attachments.saveImage → official-shaped {path,image}
//   glob       → remote find (conservative -name filter + mtime sort) → local rgGlobToRegExp exact filter → official-shaped {root,paths}
//   grep       → remote grep -rInHE (-I binary / hidden exclusion / include brace expansion / timeout) → official-shaped {matches:[{path,lineNumber,line}]}
// Errors are uniformly converted to a message carrying hostId/stage/remote command/exit code/output tail — never silent.
import { ESCALATION_TARGETS, approveEscalation, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox';
import { buildSearchCaps, createGlobTool, createGrepTool } from './search.js';
import { buildFsCaps, createReadTool, createWriteTool, createEditTool, createReadImageTool } from './fs.js';
import { createBashTool } from './bash.js';
import { toolCwd } from '../src/workspace/current.js';
import { routeByCwd } from '../src/workspace/router.js';

export const name = 'dsh-ssh-toolkit-tools';
// shell/fs are injected to read sandboxMode, matching how the official tools advertise
// sandbox_permissions/justification (official tool-bash injects 'shell', tool-fs injects 'fs').
export const inject = ['tools', 'shell', 'fs'];
// ═══════════════════════════════════════════════════════════════════════════
// Routing / remote execution helpers
// ═══════════════════════════════════════════════════════════════════════════
function getHostConfig(ctx, hostId) {
  let host;
  try {
    const pool = ctx.get('sshPool');
    if (pool && typeof pool.getHost === 'function') host = pool.getHost(hostId);
  } catch { host = undefined; }
  if (!host || typeof host !== 'object') {
    throw new Error(`remote host "${hostId}" is not configured in dsh-ssh-hosts — add it in Settings → SSH hosts, or the workspace placeholder refers to a removed host`);
  }
  return { ...host, id: hostId };
}

async function acquireRemote(ctx, hostId, signal) {
  const pool = ctx.get('sshPool');
  if (!pool || typeof pool.acquire !== 'function') {
    throw new Error('sshPool service unavailable — is the dsh-ssh-toolkit host plugin (bundle) loaded? (tools need the bundle patch row "dsh-ssh-toolkit")');
  }
  const cfg = getHostConfig(ctx, hostId);
  const conn = await pool.acquire(cfg, { signal });
  return { pool, conn, cfg };
}

function abortIfSignalled(exec) {
  if (exec && exec.signal && exec.signal.aborted) {
    const e = new Error('tool call aborted');
    e.name = 'AbortError';
    throw e;
  }
}

// ── Remote sandbox permissions (fence at the tool layer; mirrors official resolvePolicy/approveEscalation) ──
// Session effective mode = ctx.sandboxPolicy.resolve({session}).mode (session-level override beats the
// deployment default); falls back to the fs/shell sandboxMode capability facts; when none exist (no sandbox
// backend), treat as danger-full-access.
function resolveRemoteSandboxMode(ctx, exec) {
  const policy = ctx.get('sandboxPolicy');
  if (policy && typeof policy.resolve === 'function') {
    const resolved = policy.resolve(exec && exec.agent ? { session: exec.agent.session } : {});
    if (resolved && typeof resolved.mode === 'string') return resolved.mode;
  }
  const fsMode = ctx.get('fs')?.sandboxMode;
  if (fsMode !== undefined) return fsMode;
  const shellMode = ctx.get('shell')?.sandboxMode;
  if (shellMode !== undefined) return shellMode;
  return 'danger-full-access';
}

// Resolve the mutation "effective interception mode" (read-only | workspace-write | danger-full-access).
// The effective mode always comes from resolveRemoteSandboxMode and is independent of escalationModes —
// even when the remote-routing context (remoteRouting) disables escalation, the three-mode denial semantics
// in policy.js are preserved as-is.
// escalationModes only control the "escalation lever": approval (approveEscalation) runs only when >0 and
// the model explicitly passed sandbox_permissions; at 0, remote escalation is meaningless (approval can only
// relax the local executor, not the remote path) — bail with the official-shaped "unavailable" message
// (mirroring dsh-tool-fs resolvePolicy / dsh-tool-bash approveBashEscalation: "sandbox_permissions is not
// available in this composition").
async function resolveRemoteEffectiveMode(ctx, exec, args, toolName, escalationModes, subject) {
  validateEscalationArgs(args.sandbox_permissions, args.justification);
  const standingMode = resolveRemoteSandboxMode(ctx, exec);
  if (args.sandbox_permissions === void 0 || args.justification === void 0) return standingMode;
  if (escalationModes.length === 0) {
    const capability = subject === 'command' ? 'executor' : 'filesystem';
    throw new Error(`sandbox_permissions is not available in this composition (no sandboxing ${capability} to escalate)`);
  }
  // The 0.3 RC treats narrower requests as a no-op and keeps full access.
  // Preserve the 0.2 remote adapter's rejection before any SSH acquisition.
  if (standingMode === 'danger-full-access' && args.sandbox_permissions === 'workspace-write') {
    throw new Error('sandbox escalation to "workspace-write" is not strictly wider than this call\'s current "danger-full-access" mode');
  }
  return approveEscalation(
    {
      requestedMode: args.sandbox_permissions,
      effectiveMode: standingMode,
      justification: args.justification,
      subject,
    },
    {
      approver: ctx.get('approval'),
      agent: exec.agent,
      callId: exec.callId,
      toolName,
      signal: exec.signal,
    },
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool definition construction + registration (the reusable form for preset-independent routing).
// buildRoutedToolDefinitions(ctx, config): pure construction of the seven tool defs (no registration).
// registerRoutedTools(agentCtx, names, config): registers each named def on agentCtx.tools.
//   - apply(ctx) (remoteRouting=false, local-delegation mode) registers all seven, for tests/verify scripts;
//   - the agent/created hook in index.js registers on the agent's own scope (shadowing preset official tools).
// ═══════════════════════════════════════════════════════════════════════════
export const ROUTED_TOOL_NAMES = ['bash', 'read', 'write', 'edit', 'read_image', 'glob', 'grep'];
// Marker for routed tools (a non-enumerable Symbol set on each def at registration; for debug/verify: a
// tool in the agent's view carrying this marker is a routed implementation).
export const ROUTED_TOOL_MARKER = Symbol('dsh-ssh-toolkit/routed-tool');

function buildRoutedToolDefinitions(ctx, config, originals) {
  const fsCaps = buildFsCaps(config);
  const backgroundEnabled = config.enableRunInBackground ?? true;
  // remoteRouting=true marks a "pure remote routing" registration (agent/created hook, only serves
  // remote-cwd sessions/subagents): the remote has no local sandbox runner, so escalation (approval only
  // relaxes the local executor) is meaningless for remote paths → escalationModes is always empty and
  // sandbox_permissions/justification never enter the schema — matching official behavior, which writes
  // those two fields only when escalationModes.length > 0 (dsh-tool-fs/lib/index.js L617/L771,
  // dsh-tool-bash/lib/index.js L285).
  // Default false: remoteRouting=false is the local-delegation mode (now used only by apply() for
  // tests/verify), keeping local escalation semantics identical to official.
  const remoteRouting = config.remoteRouting === true;
  const bashEscalationModes = remoteRouting ? [] : (ctx.get('shell')?.sandboxMode === undefined ? [] : ESCALATION_TARGETS);
  const fsEscalationModes = remoteRouting ? [] : (ctx.get('fs')?.sandboxMode === undefined ? [] : ESCALATION_TARGETS);
  const searchCaps = buildSearchCaps(config);

  // Local branch: delegate to the official same-named tool registered in the host composition
  // (byte-for-byte identical). If missing (e.g. tool-bash disabled on win32) → a clear error.
  function delegateLocal(toolName, args, exec) {
    const official = originals.get(toolName);
    if (typeof official?.execute !== 'function' || official[ROUTED_TOOL_MARKER]) {
      throw new Error(`tool "${toolName}" is unavailable locally: the official @deepseek-ai/dsh-tool-* implementation is not registered in this composition`);
    }
    if (exec.host !== undefined && official.host !== 'bound') {
      throw new Error(`tool "${toolName}" does not support native DSH execution hosts`);
    }
    return official.execute(args, exec);
  }

  // DSH validates the result against the shadow's schema even when a call
  // delegates to a native host. Its 0.4 bash adds cwd and a promoted result.
  const bashOutput = originals.get('bash')?.output;
  const includeCwd = bashOutput?.schema?.oneOf?.some(branch => branch.properties?.cwd);
  const defs = {
    bash: createBashTool({ ctx, includeCwd, enableRemoteBash: config.enableRemoteBash ?? true, backgroundEnabled, bashEscalationModes, delegateLocal, acquireRemote, abortIfSignalled, resolveRemoteEffectiveMode }),
    read: createReadTool({ ctx, fsCaps, delegateLocal, acquireRemote, abortIfSignalled }),
    write: createWriteTool({ ctx, fsCaps, fsEscalationModes, delegateLocal, acquireRemote, abortIfSignalled, resolveRemoteEffectiveMode }),
    edit: createEditTool({ ctx, fsCaps, fsEscalationModes, delegateLocal, acquireRemote, abortIfSignalled, resolveRemoteEffectiveMode }),
    read_image: createReadImageTool({ ctx, delegateLocal, acquireRemote, abortIfSignalled }),
    glob: createGlobTool({ ctx, searchCaps, delegateLocal, acquireRemote, abortIfSignalled }),
    grep: createGrepTool({ ctx, searchCaps, delegateLocal, acquireRemote, abortIfSignalled }),
  };

  if (includeCwd) defs.bash.output = bashOutput;

  // DSH 0.4 introduced a local patch writer. It must never mutate the empty
  // placeholder (or an absolute local path) on an SSH workspace's behalf.
  const patch = originals.get('apply_patch');
  if (patch) {
    const base = patch.origin ?? patch;
    defs.apply_patch = {
      name: 'apply_patch',
      description: 'Unavailable on SSH workspaces. Use edit or write to change remote files.',
      parameters: base.parameters,
      output: base.output,
      async execute(args, exec) {
        if (routeByCwd(toolCwd(exec)).kind === 'remote') {
          throw new Error('apply_patch is unavailable in SSH workspaces. Use edit or write instead.');
        }
        return delegateLocal('apply_patch', args, exec);
      },
    };
  }
  for (const [name, official] of originals) {
    if (official?.host !== 'bound' || !defs[name]) continue;
    defs[name].host = 'bound';
    // Preserve search diagnostics and image metadata in native results.
    if (['grep', 'glob', 'read_image'].includes(name) && official.output?.schema) defs[name].output = official.output;
  }
  return defs;
}

/** Snapshot official definitions before the first scoped registration. */
export function registerRoutedTools(agentCtx, names, config = {}, originals) {
  originals ??= new Map(names.map(name => [name, agentCtx.tools.get?.(name)]));
  const defs = buildRoutedToolDefinitions(agentCtx, config, originals);
  const registered = [];
  for (const name of names) {
    const def = defs[name];
    if (def === undefined) {
      throw new Error('[dsh-ssh-toolkit] unknown routed tool name "' + name + '" (expected one of: ' + ROUTED_TOOL_NAMES.join('/') + ')');
    }
    Object.defineProperty(def, ROUTED_TOOL_MARKER, { value: true }); // mark routed tool (non-enumerable)
    agentCtx.tools.register(def);
    registered.push(name);
  }
  return { names: registered };
}

// apply(ctx): registers all seven same-named routed tools on ctx (remoteRouting=false, local-delegation
// mode). Production routing goes through the agent/created hook in index.js via registerRoutedTools with
// remoteRouting=true; this apply() is only a registration helper for tests and verify scripts.
export function apply(ctx, config = {}) {
  registerRoutedTools(ctx, ROUTED_TOOL_NAMES, config);
  ctx.logger?.info('[dsh-ssh-toolkit] tools registered: bash/read/write/edit/read_image/glob/grep');
}
