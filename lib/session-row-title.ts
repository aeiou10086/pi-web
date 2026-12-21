import { skillExpansionToCommand } from "./slash-display";

export const SESSION_TITLE_MAX_CODE_POINTS = 50;

/**
 * The sidebar's exact title rule, shared with server-side display titles.
 * A stored name is unchanged; otherwise restore an SDK-expanded skill to its
 * command, keep the first 50 Unicode code points, then fall back to 12 id chars.
 * No server imports or notification-only cleanup belong in this helper.
 */
export function sessionRowTitle(session: { id: string; name?: string; firstMessage: string }): string {
  const displayFirstMessage = skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
  // A cut through an emoji must not leave half of its surrogate pair.
  return session.name || Array.from(displayFirstMessage).slice(0, SESSION_TITLE_MAX_CODE_POINTS).join("") || session.id.slice(0, 12);
}
