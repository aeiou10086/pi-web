import type { SessionData } from "../hooks/useAgentSession";
import type { SessionInfo } from "./types";
import { isRemoteIoPath } from "./remote-io-path";
import { isRemoteWorkspaceKey } from "./remote-workspace-key";
import { isSshAnchor } from "./ssh-project";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";
import { sessionViewReadUrl } from "./session-view-prefetch";

/** Neither a direct read nor a recovered list may route SSH via a local
 * lookalike path. An anchor alone can still open a session by its id. */
export function hasInitialSessionRoute({ cwd, projectKey, remoteWorkspace }: SessionInfo): boolean {
  if (typeof cwd !== "string" || !cwd) return false;
  if (!remoteWorkspace && !projectKey?.startsWith("remote:")) return !isRemoteIoPath(cwd) || isSshAnchor(cwd);
  const key = remoteWorkspace?.workspaceKey ?? projectKey;
  return isSshAnchor(cwd) && typeof key === "string" && isRemoteWorkspaceKey(key)
    && (!projectKey || projectKey === key) && (!remoteWorkspace?.anchorDir || remoteWorkspace.anchorDir === cwd);
}

// A URL/tab restore makes the mount's authoritative read before there is a
// chat. Transfer the whole reply (including tools, wrapperRebuilt and revision)
// once, by exact selection. Neither catalogue rows nor later visits inherit it.
const transfers = new WeakMap<SessionInfo, SessionData>();

/** Preserve the distinction between a confirmed 404 and a read that simply
 * supplied no usable details. Only the former invalidates remembered ids. */
export async function readInitialSession(id: string, signal: AbortSignal): Promise<SessionInfo | "not-found" | null> {
  if (signal.aborted || !SESSION_ID_PATTERN.test(id)) return null;
  const response = await fetch(sessionViewReadUrl(id, true), { signal, cache: "no-store", priority: "high" });
  if (response.status === 404) return "not-found";
  if (!response.ok) return null;
  const data = await response.json() as SessionData & { info?: SessionInfo };
  const row = data?.info;
  if (signal.aborted || row?.id !== id || data.sessionId !== id || typeof row.cwd !== "string" || !row.cwd
    || data.treeFormat !== "summary" || !Array.isArray(data.tree) || !Array.isArray(data.context?.messages)) return null;
  transfers.set(row, data);
  return row;
}

export async function fetchInitialSession(id: string, signal: AbortSignal): Promise<SessionInfo | null> {
  const result = await readInitialSession(id, signal);
  return result === "not-found" ? null : result;
}

export function takeInitialSession(row: SessionInfo): SessionData | undefined {
  const data = transfers.get(row);
  transfers.delete(row);
  return data;
}
