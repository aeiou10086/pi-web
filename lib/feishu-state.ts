import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { type FeishuAppConfig, isCurrentFeishuConfig } from "./feishu-config";
import { acceptReceipt, type ReceiptArchive } from "./feishu-receipts";
import { getAgentDir } from "./session-reader";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";

interface FeishuSessionEntry {
  number: number;
  name: string;
  updatedAt: number;
  lastAnswerId?: string;
  previousAnswerIds?: string[];
}

interface FeishuState {
  appId: string;
  chatId: string;
  nextNumber: number;
  sessions: Record<string, FeishuSessionEntry>;
  recentMessageIds: string[];
  archive?: ReceiptArchive;
}

function statePath(): string {
  return join(getAgentDir(), "feishu-state.json");
}

// One Node process owns the bridge. Read/modify/atomic replace without yielding,
// including across Next bundles. Never reset a damaged registry and reuse its numbers.
function loadState(config: FeishuAppConfig): FeishuState | null {
  if (!isCurrentFeishuConfig(config)) return null;
  try {
    const state: FeishuState = JSON.parse(readFileSync(statePath(), "utf8"));
    // A legacy chat-only registry cannot establish which app owned its numbers.
    if (state.chatId !== config.chatId || state.appId !== config.appId) return null;
    if (!state.sessions || typeof state.sessions !== "object" || Array.isArray(state.sessions)) return null;
    if (!Number.isSafeInteger(state.nextNumber) || state.nextNumber < 1) return null;
    const numbers = new Set<number>();
    for (const [id, entry] of Object.entries(state.sessions)) {
      if (!SESSION_ID_PATTERN.test(id) || !Number.isSafeInteger(entry.number) || entry.number < 1
        || numbers.has(entry.number) || typeof entry.name !== "string" || !Number.isFinite(entry.updatedAt)) return null;
      if (entry.lastAnswerId !== undefined && typeof entry.lastAnswerId !== "string") return null;
      if (entry.previousAnswerIds !== undefined && (!Array.isArray(entry.previousAnswerIds)
        || !entry.previousAnswerIds.every((id) => typeof id === "string"))) return null;
      numbers.add(entry.number);
      state.nextNumber = Math.max(state.nextNumber, entry.number + 1);
    }
    if (state.archive !== undefined && (!state.archive || typeof state.archive !== "object" || Array.isArray(state.archive)
      || !Object.keys(state.archive).every((key) => /^[a-f0-9]{2}$/.test(key)))) return null;
    if (state.recentMessageIds === undefined) state.recentMessageIds = [];
    if (!Array.isArray(state.recentMessageIds) || !state.recentMessageIds.every((id) => typeof id === "string")) return null;
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    return { appId: config.appId, chatId: config.chatId, nextNumber: 1, sessions: {}, recentMessageIds: [] };
  }
}

function saveState(state: FeishuState): void {
  writePrivateFileAtomicSync(statePath(), `${JSON.stringify(state, null, 2)}\n`);
}

/** Claim before awaiting the RPC or acknowledging it: a retry must not repeat a prompt. */
export function claimFeishuMessage(config: FeishuAppConfig, messageId: string): boolean {
  const state = loadState(config);
  if (!state || state.recentMessageIds.includes(messageId)) return false;
  const ids = state.recentMessageIds;
  if (!acceptReceipt(state, null, messageId, ids.length >= 512 ? ids[0] : undefined)) return false;
  if (ids.length >= 512) ids.shift();
  ids.push(messageId);
  saveState(state);
  return true;
}

export function registerFeishuSession(config: FeishuAppConfig, sessionId: string, name: string, answerId: string): number | null {
  const state = loadState(config);
  if (!state || !SESSION_ID_PATTERN.test(sessionId) || !answerId) return null;
  const existing = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId] : undefined;
  if (existing?.lastAnswerId === answerId || existing?.previousAnswerIds?.includes(answerId)) return null;
  const number = existing?.number ?? state.nextNumber++;
  if (!Number.isSafeInteger(state.nextNumber)) return null;
  // Upgrade already bound registries in place. Both acknowledged and uncertain
  // deliveries keep their claims, including every ID still present at upgrade.
  const previousAnswerIds = existing?.previousAnswerIds ?? [];
  if (existing?.lastAnswerId) previousAnswerIds.push(existing.lastAnswerId);
  if (!acceptReceipt(state, sessionId, answerId, previousAnswerIds.length >= 32 ? previousAnswerIds[0] : undefined)) return null;
  if (previousAnswerIds.length >= 32) previousAnswerIds.shift();
  state.sessions[sessionId] = { number, name, updatedAt: Date.now(), lastAnswerId: answerId, previousAnswerIds };
  saveState(state);
  return number;
}

export function listFeishuSessions(config: FeishuAppConfig) {
  const state = loadState(config);
  if (!state) return [];
  return Object.entries(state.sessions)
    .map(([sessionId, { number, name, updatedAt }]) => ({ sessionId, number, name, updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
