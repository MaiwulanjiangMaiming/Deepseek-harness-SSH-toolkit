// The session header describes its original project. DSH 0.4 can change
// directories and select a native execution host without changing that header.
export function currentWorkspace(agent) {
  const session = agent?.session;
  if (!session) return { cwd: undefined, host: undefined };
  const directory = agent?.ctx?.get?.('workingDirectory');
  if (directory == null) return { cwd: session.header?.cwd, host: undefined };
  const host = directory.host?.(session);
  const cwd = directory.get(session);
  if (typeof cwd !== 'string' || !cwd) throw new Error('DSH working directory unavailable');
  return { cwd, host };
}

// Workspace entities since 0.4 identify a separate environment record.
// Never use a stale path if its current environment cannot be resolved.
export function workspacePath(registry, entity) {
  if (!entity) return undefined;
  if (entity.defaultEnvironmentId === undefined) return entity.path;
  try {
    return registry?.environments?.mainDirectory?.(entity.defaultEnvironmentId);
  } catch {
    return undefined;
  }
}

// A native execution host bound by DSH takes precedence over a local SSH
// placeholder. Never hand an unbound call for a native host to local tools.
export function toolCwd(exec) {
  if (exec.host !== undefined) return undefined;
  const { cwd, host } = currentWorkspace(exec.agent);
  if (host !== undefined) throw new Error('DSH execution host is not bound to this tool call');
  if (!cwd) throw new Error('DSH working directory unavailable');
  return cwd;
}
