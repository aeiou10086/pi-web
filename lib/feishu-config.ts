import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./session-reader";

/** Operator-provisioned p2p chat. Legacy state.chatId was learned from *any* sender. */
export interface FeishuAppConfig {
  appId: string;
  appSecret: string;
  chatId: string;
}

export function loadFeishuAppConfig(): FeishuAppConfig | null {
  // Both staging and prod run `next start` from the same build.
  if (process.env.PIWEB_ROLE !== "prod") return null;
  try {
    const { appId, appSecret, chatId } = JSON.parse(readFileSync(join(getAgentDir(), "feishu-app.json"), "utf8"));
    if (typeof appId === "string" && appId.trim() && typeof appSecret === "string" && appSecret.trim()
      && typeof chatId === "string" && /^oc_[A-Za-z0-9_-]+$/.test(chatId)) {
      return { appId: appId.trim(), appSecret: appSecret.trim(), chatId };
    }
  } catch {
    // Missing or malformed configuration disables both directions.
  }
  return null;
}

/** Never redirect queued work to a new binding or keep using revoked settings. */
export function isCurrentFeishuConfig(expected: FeishuAppConfig): boolean {
  const current = loadFeishuAppConfig();
  return current?.appId === expected.appId && current.appSecret === expected.appSecret && current.chatId === expected.chatId;
}
