import { SESSION_REFERENCE_TAG } from "./session-reference";
import { splitSessionReferences } from "./session-reference-block";
import type { SessionEntry } from "./types";

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("").trim();
}

/** A transcript can itself discuss the closing tag. The UI can show ambiguous
 * text, but a notification must not forward a quote's tail as the user's words. */
function question(text: string): string {
  const open = `<${SESSION_REFERENCE_TAG} `;
  const close = `</${SESSION_REFERENCE_TAG}>`;
  const start = text.indexOf(open);
  if (start < 0) return text;
  const parts = splitSessionReferences(text);
  // A literal close followed by an example opening tag can look balanced to
  // the UI parser. Trust only complete, expander-shaped outer blocks here.
  const ambiguous = parts.some((part) => part.kind === "text"
    ? part.text.includes(close) || part.text.includes(open)
    : !part.id || !part.path || !part.raw.endsWith(`\n${close}`));
  if (!ambiguous) {
    return parts.map((part) => part.kind === "text" ? part.text : `#${part.title.trim() || part.id.slice(0, 8)}`).join("\n\n");
  }

  // On unmatched delimiters withhold the entire ambiguous span. The expander
  // writes its real closing tag on a new line. No such end: withhold the rest.
  const end = text.lastIndexOf(`\n${close}`);
  const tail = end > text.lastIndexOf(open) ? text.slice(end + 1 + close.length).trimStart() : "";
  return [text.slice(0, start).trimEnd(), "#引用会话", tail].filter(Boolean).join("\n\n");
}

/** Use the completed wrapper's active branch, not the last lines of a multi-branch file. */
export function readSessionQA(branch: readonly SessionEntry[]) {
  let firstPrompt = "";
  let lastUser = "";
  let answerId = "";
  let lastAssistant = "";
  let failed = false;
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") {
      // Collapse before deriving either the title/preview or Q, never after truncation.
      lastUser = question(textFromContent(message.content));
      firstPrompt ||= lastUser;
      // An unanswered question must never appear with a previous turn's answer.
      answerId = lastAssistant = "";
      failed = false;
    } else if (message.role === "assistant") {
      answerId = entry.id;
      lastAssistant = textFromContent(message.content);
      failed = message.stopReason === "error" || Boolean(message.errorMessage);
    }
  }
  return { firstPrompt, lastUser, answerId, lastAssistant, failed };
}
