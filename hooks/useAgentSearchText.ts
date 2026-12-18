import { useEffect, useState } from "react";
import { MAX_SESSION_STATS_IDS } from "@/lib/session-stats";
import type { SessionInfo } from "@/lib/types";

/** Fetch only missing prompts, once per open switcher, never on each keystroke
 * or stats poll. A pending row joins the request when the catalogue hydrates. */
export function useAgentSearchText(sessions: readonly SessionInfo[], filtering: boolean) {
  const [messages, setMessages] = useState(() => new Map<string, string>());
  const missing = filtering ? sessions.filter((row) => !row.detailsPending && !row.transient && !messages.has(row.id))
    .map((row) => row.id).sort().join(",") : "";
  useEffect(() => {
    if (!missing) return;
    const controller = new AbortController();
    const load = async () => {
      const ids = missing.split(",");
      const found = new Map<string, string>();
      for (let start = 0; start < ids.length; start += MAX_SESSION_STATS_IDS) {
        const res = await fetch("/api/sessions/search/agents", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: ids.slice(start, start + MAX_SESSION_STATS_IDS) }),
          signal: controller.signal, cache: "no-store",
        });
        if (!res.ok) return;
        const data = await res.json() as { messages: Record<string, string> };
        if (controller.signal.aborted) return;
        for (const [id, text] of Object.entries(data.messages)) found.set(id, text.toLowerCase());
      }
      setMessages((previous) => new Map([...previous, ...found]));
    };
    void load().catch(() => { /* Titles and profiles still match offline. */ });
    return () => controller.abort();
  }, [missing]);
  return messages;
}
