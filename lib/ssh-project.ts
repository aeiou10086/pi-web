import { isRemoteWorkspaceKey, parseRemoteWorkspaceKey } from "./remote-workspace-key";
import type { RemoteWorkspace } from "./remote-workspace";

/** Routing hint, never an authorization decision. Only the server creates anchors. */
export function isSshAnchor(cwd: string): boolean {
  return /^(?:[/\\]|[a-z]:[/\\]).*[/\\]remote-workspaces[/\\][a-f0-9]{16}$/i.test(cwd);
}

export function sshProjectLabel(key: string): string | null {
  const target = parseRemoteWorkspaceKey(key);
  if (!target) return null;
  const { username, host, port, workspacePath } = target;
  return `SSH · ${username}@${host}${port === 22 ? "" : `:${port}`}:${workspacePath}`;
}

/** Never substitute the display label, key or remote POSIX path for a missing anchor. */
export function sshTarget(remote: Pick<RemoteWorkspace, "anchorDir" | "workspaceKey" | "cwd">) {
  const { anchorDir, workspaceKey, cwd } = remote;
  if (!anchorDir || !isSshAnchor(anchorDir) || typeof workspaceKey !== "string"
    || parseRemoteWorkspaceKey(workspaceKey)?.workspacePath !== cwd || !cwd) {
    throw new Error("Invalid SSH workspace");
  }
  return { cwd: anchorDir, projectRoot: anchorDir, projectKey: workspaceKey };
}

// Fresh composers have no catalogue row yet. Keep only the identity, never the
// SSH command, and never use browser storage to choose an execution directory.
const prefix = "pi-web:ssh-project:";
export function rememberSshKey(cwd: string, key: string) {
  if (!isSshAnchor(cwd) || !isRemoteWorkspaceKey(key)) return;
  try { window.localStorage.setItem(prefix + cwd, key); } catch { /* best effort */ }
}

export function recalledSshKey(cwd: string): string | null {
  if (!isSshAnchor(cwd)) return null;
  try {
    const key = window.localStorage.getItem(prefix + cwd);
    return key && isRemoteWorkspaceKey(key) ? key : null;
  } catch { return null; }
}
