import type { SessionEntry } from "./types";

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text).join("").trim();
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
      lastUser = textFromContent(message.content);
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
