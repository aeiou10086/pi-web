import type { SessionInfo } from "./types";
import type { SessionData } from "../hooks/useAgentSession";

// Transfer exactly one fresh detail read from URL/tab restoration to the
// mounted chat. Key by the exact row, not ID: a later visit must revalidate.
// Never persist history in browser storage or include it in a catalogue row.
const transfers = new WeakMap<SessionInfo, SessionData>();

export async function fetchInitialSession(id: string, signal: AbortSignal): Promise<SessionInfo | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return null;
  const res = await fetch(`/api/sessions/${encodeURIComponent(id)}?deferThinking=1&deferMedia=1&tree=summary&force=1`, {
    signal, cache: "no-store", priority: "high",
  });
  if (!res.ok) return null;
  const data = await res.json() as SessionData & { info?: SessionInfo };
  const row = data.info;
  if (signal.aborted || row?.id !== id || data.sessionId !== id || !row.cwd
    || data.treeFormat !== "summary" || !Array.isArray(data.context?.messages)) return null;
  transfers.set(row, data);
  return row;
}

export function takeInitialSession(row: SessionInfo): SessionData | undefined {
  const data = transfers.get(row);
  transfers.delete(row);
  return data;
}
