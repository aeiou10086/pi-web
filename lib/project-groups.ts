import type { SessionInfo } from "./types";
import { workspaceKeyOf } from "./workspace-memory";

export interface RecentProject {
  /** Stable server-provided identity used for comparison and Map keys. */
  key: string;
  /** Local project path or SSH workspace label for display. */
  root: string;
}

/** A transient sibling may have only the anchor cwd. Never infer SSH from a
 *  shared ordinary cwd: it may also be the name of a local project. */
function projectLookup(sessions: readonly SessionInfo[]) {
  const anchors = new Map<string, NonNullable<SessionInfo["remoteWorkspace"]>>();
  for (const { cwd, remoteWorkspace } of sessions) {
    if (remoteWorkspace && /[/\\]remote-workspaces[/\\][^/\\]+[/\\]?$/.test(cwd)) {
      anchors.set(cwd, remoteWorkspace);
    }
  }
  return (session: SessionInfo): RecentProject => {
    const remote = session.remoteWorkspace ?? anchors.get(session.cwd);
    if (remote) return { key: remote.workspaceKey, root: remote.label };
    return { key: workspaceKeyOf(session), root: session.projectRoot ?? session.cwd };
  };
}

/** Projects sorted by most recent activity and deduplicated by stable key. */
export function getRecentProjects(sessions: readonly SessionInfo[]): RecentProject[] {
  const projectOf = projectLookup(sessions);
  const latestByProject = new Map<string, { root: string; modified: string }>();
  for (const session of sessions) {
    const { key, root } = projectOf(session);
    if (!root || !key) continue;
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
  const projectOf = projectLookup(sessions);
  const counts = new Map<string, { running: number; unread: number }>();
  for (const session of sessions) {
    const { key } = projectOf(session);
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

export function sessionsForProject(sessions: readonly SessionInfo[], projectKey: string): SessionInfo[] {
  const projectOf = projectLookup(sessions);
  return sessions.filter((session) => projectOf(session).key === projectKey);
}
