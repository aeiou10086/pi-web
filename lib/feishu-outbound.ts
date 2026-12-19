import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { sendFeishuTextChunked } from "./feishu-client";
import { loadFeishuAppConfig } from "./feishu-config";
import { readSessionQA } from "./feishu-session-qa";
import { registerFeishuSession } from "./feishu-state";

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function shortenHome(value: string): string {
  const home = homedir();
  if (value === home) return "~";
  if (value.startsWith(home + "/")) return `~${value.slice(home.length)}`;
  return value;
}

function preview(value: string, limit: number): string {
  const chars = Array.from(value.slice(0, 2 * limit + 1));
  return chars.length > limit ? `${chars.slice(0, limit).join("")}……` : value;
}

/** Snapshot before any await: another prompt or a branch change may follow immediately. */
export async function sendFeishuCompletionNotification(
  sessionId: string,
  sessionName: string | undefined,
  manager: Pick<SessionManager, "getSessionId" | "getBranch" | "getCwd">,
): Promise<void> {
  const config = loadFeishuAppConfig();
  if (!config || manager.getSessionId() !== sessionId) return;
  const qa = readSessionQA(manager.getBranch());
  if (!qa.answerId) return;
  // The prompt-derived preview is for this notification only, not the durable registry.
  const title = sessionName?.trim();
  const name = preview((title || qa.firstPrompt || sessionId).split("\n", 1)[0], 40);
  const number = registerFeishuSession(config, sessionId, title ? name : sessionId, qa.answerId);
  if (number === null) return;

  const lines = [
    `🔷 [${number}] ${name}${qa.failed ? " ❌" : ""}`,
    `📂 ${shortenHome(manager.getCwd())}`,
    `🕐 ${formatTimestamp(new Date())}`,
  ];
  if (qa.firstPrompt) lines.push(preview(qa.firstPrompt, 80));
  if (qa.lastUser) lines.push("", "═══════════════", "", "𝗤:", qa.lastUser);
  // Raw provider errors can contain request details. Only forward visible text.
  lines.push("", "───────────────", "", "𝗔:", qa.lastAssistant || (qa.failed ? "❌ 运行出错" : "(无回复内容)"));
  await sendFeishuTextChunked(config, lines.join("\n"));
}
