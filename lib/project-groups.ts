import type { SessionInfo } from "./types";

export interface RecentProject {
  /** Stable server-provided identity used for comparison and Map keys. */
  key: string;
  /** Original project path used for display and filesystem operations. */
  root: string;
}

type RemoteIdentity = NonNullable<SessionInfo["remoteWorkspace"]>;

/**
 * Remote identity by local cwd.
 *
 * A remote workspace runs inside `<agentDir>/remote-workspaces/<hash>`, and
 * sub-agent/fork rows inherit that anchor cwd without copying the remote
 * descriptor. Resolve them against a sibling row that still has it, so the
 * anchor path never becomes a project of its own.
 */
function remoteByCwdOf(sessions: readonly SessionInfo[]): Map<string, RemoteIdentity> {
  const byCwd = new Map<string, RemoteIdentity>();
  for (const session of sessions) {
    if (session.remoteWorkspace && session.cwd) byCwd.set(session.cwd, session.remoteWorkspace);
  }
  return byCwd;
}

function resolveIdentity(
  session: SessionInfo,
  remoteByCwd: ReadonlyMap<string, RemoteIdentity>,
): { key: string; root: string } {
  const remote = session.remoteWorkspace
    ?? (session.cwd ? remoteByCwd.get(session.cwd) : undefined);
  const key = session.projectKey ?? remote?.workspaceKey ?? session.projectRoot ?? session.cwd;
  // Remote workspaces are labelled by their SSH identity; the local anchor path
  // is an implementation detail the user cannot pick.
  const root = remote?.label ?? session.projectRoot ?? session.cwd;
  return { key, root };
}

/** Projects sorted by most recent activity and deduplicated by stable key. */
export function getRecentProjects(sessions: readonly SessionInfo[]): RecentProject[] {
  const remoteByCwd = remoteByCwdOf(sessions);
  const latestByProject = new Map<string, { root: string; modified: string }>();
  for (const session of sessions) {
    const { key, root } = resolveIdentity(session, remoteByCwd);
    if (!key || !root) continue;
    const previous = latestByProject.get(key);
    if (!previous || session.modified > previous.modified) {
      latestByProject.set(key, { root, modified: session.modified });
    }
  }
  return [...latestByProject.entries()]
    .sort((a, b) => b[1].modified.localeCompare(a[1].modified))
    .map(([key, { root }]) => ({ key, root }));
}

export function getProjectActivity(
  sessions: readonly SessionInfo[],
  runningSessionIds: ReadonlySet<string>,
  unreadSessionIds: ReadonlySet<string>,
): Map<string, { running: number; unread: number }> {
  const remoteByCwd = remoteByCwdOf(sessions);
  const counts = new Map<string, { running: number; unread: number }>();
  for (const session of sessions) {
    const { key } = resolveIdentity(session, remoteByCwd);
    if (!key) continue;
    let entry = counts.get(key);
    if (!entry) {
      entry = { running: 0, unread: 0 };
      counts.set(key, entry);
    }
    if (runningSessionIds.has(session.id)) entry.running++;
    if (unreadSessionIds.has(session.id)) entry.unread++;
  }
  return counts;
}

export function sessionsForProject(
  sessions: readonly SessionInfo[],
  projectKey: string,
): SessionInfo[] {
  const remoteByCwd = remoteByCwdOf(sessions);
  return sessions.filter((session) => resolveIdentity(session, remoteByCwd).key === projectKey);
}
