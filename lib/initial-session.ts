import type { SessionData } from "../hooks/useAgentSession";
import type { SessionInfo } from "./types";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";
import { sessionViewReadUrl } from "./session-view-prefetch";

// A URL/tab restore makes the mount's authoritative read before there is a
// chat. Transfer the whole reply (including tools, wrapperRebuilt and revision)
// once, by exact selection. Neither catalogue rows nor later visits inherit it.
const transfers = new WeakMap<SessionInfo, SessionData>();

export async function fetchInitialSession(id: string, signal: AbortSignal): Promise<SessionInfo | null> {
  if (signal.aborted || !SESSION_ID_PATTERN.test(id)) return null;
  const response = await fetch(sessionViewReadUrl(id, true), { signal, cache: "no-store", priority: "high" });
  if (!response.ok) return null;
  const data = await response.json() as SessionData & { info?: SessionInfo };
  const row = data?.info;
  if (signal.aborted || row?.id !== id || data.sessionId !== id || typeof row.cwd !== "string" || !row.cwd
    || data.treeFormat !== "summary" || !Array.isArray(data.tree) || !Array.isArray(data.context?.messages)) return null;
  transfers.set(row, data);
  return row;
}

export function takeInitialSession(row: SessionInfo): SessionData | undefined {
  const data = transfers.get(row);
  transfers.delete(row);
  return data;
}
