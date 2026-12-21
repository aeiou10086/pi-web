import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { catalogFirstMessage } from "./session-reader";
import { SESSION_TITLE_MAX_CODE_POINTS, sessionRowTitle } from "./session-row-title";

/** Notification-only cleanup: one visible line, with no control/format characters. */
function titleText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

/**
 * Read the live manager at the final task-idle boundary, not a cached name or
 * an assistant/report body. Named sessions avoid getEntries(), which copies
 * the entire history. The unnamed title uses the catalogue's skill/# summary
 * (bounded to 500 code units) and the sidebar's shared title rule.
 * Only a bounded display title leaves this helper; an empty first user message
 * (including images only), or no user, leaves the notifier its short-id fallback.
 */
export function taskCompletionTitle(
  manager: Pick<SessionManager, "getSessionId" | "getSessionName" | "getEntries">,
): string | undefined {
  const name = titleText(manager.getSessionName() ?? "");
  if (name) {
    const title = sessionRowTitle({ id: manager.getSessionId(), name, firstMessage: "" });
    // Sidebar names are uncut; the notification boundary bounds names too.
    return Array.from(title).slice(0, SESSION_TITLE_MAX_CODE_POINTS).join("").trim();
  }
  for (const entry of manager.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    // Match rpc-manager's runtimeMessageText: only text blocks, separated by spaces.
    const text = typeof content === "string" ? content : content
      .map((block) => block.type === "text" ? block.text : "")
      .filter(Boolean)
      .join(" ");
    const firstMessage = titleText(catalogFirstMessage(text));
    return firstMessage
      ? sessionRowTitle({ id: manager.getSessionId(), firstMessage }).trim()
      : undefined;
  }
  return undefined;
}
