import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { type FeishuAppConfig, isCurrentFeishuConfig } from "./feishu-config";
import { getAgentDir } from "./session-reader";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";

interface FeishuSessionEntry {
  number: number;
  name: string;
  updatedAt: number;
  lastAnswerId?: string;
}

interface FeishuState {
  appId: string;
  chatId: string;
  nextNumber: number;
  sessions: Record<string, FeishuSessionEntry>;
  recentMessageIds: string[];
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
    if (state.chatId !== config.chatId || (state.appId !== undefined && state.appId !== config.appId)) return null;
    if (!state.sessions || typeof state.sessions !== "object" || Array.isArray(state.sessions)) return null;
    if (!Number.isSafeInteger(state.nextNumber) || state.nextNumber < 1) return null;
    const numbers = new Set<number>();
    for (const [id, entry] of Object.entries(state.sessions)) {
      if (!SESSION_ID_PATTERN.test(id) || !Number.isSafeInteger(entry.number) || entry.number < 1
        || numbers.has(entry.number) || typeof entry.name !== "string" || !Number.isFinite(entry.updatedAt)) return null;
      numbers.add(entry.number);
      state.nextNumber = Math.max(state.nextNumber, entry.number + 1);
    }
    // The local-reference registry had neither appId nor delivery receipts.
    state.appId = config.appId;
    state.recentMessageIds ??= [];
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
  state.recentMessageIds = [...state.recentMessageIds.slice(-511), messageId];
  saveState(state);
  return true;
}

export function registerFeishuSession(config: FeishuAppConfig, sessionId: string, name: string, answerId: string): number | null {
  const state = loadState(config);
  if (!state || !SESSION_ID_PATTERN.test(sessionId) || !answerId) return null;
  const existing = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId] : undefined;
  if (existing?.lastAnswerId === answerId) return null;
  const number = existing?.number ?? state.nextNumber++;
  if (!Number.isSafeInteger(state.nextNumber)) return null;
  state.sessions[sessionId] = { number, name, updatedAt: Date.now(), lastAnswerId: answerId };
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
