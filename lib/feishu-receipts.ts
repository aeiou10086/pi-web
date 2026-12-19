import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { getAgentDir } from "./session-reader";

// The original ID windows stay readable by older builds. They are a hot set,
// not a retention limit. Partition older claims by digest so neither the main
// registry nor the work per claim grows with the entire delivery history.
type Page = { slot: 0 | 1; checksum: string };
export type ReceiptArchive = Record<string, string[] | Page>;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

interface Registry {
  appId: string;
  chatId: string;
  archive?: ReceiptArchive;
}

function pagePath(state: Registry, key: string, slot: number): string {
  const binding = digest(JSON.stringify([state.appId, state.chatId]));
  return join(getAgentDir(), `feishu-receipts-${binding}-${key}-${slot}.json`);
}

function readBucket(state: Registry, key: string): string[] {
  const entry = state.archive?.[key];
  if (entry === undefined) return [];
  let ids: unknown = entry;
  if (!Array.isArray(entry)) {
    if (entry.slot !== 0 && entry.slot !== 1) throw new Error("Invalid Feishu receipt slot");
    const body = readFileSync(pagePath(state, key, entry.slot), "utf8");
    if (digest(body) !== entry.checksum) throw new Error("Invalid Feishu receipt checksum");
    ids = JSON.parse(body);
  }
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.startsWith(key) && /^[a-f0-9]{64}$/.test(id))) {
    throw new Error("Invalid Feishu receipts");
  }
  return ids;
}

/** Called synchronously, before the registry commit and any external effect.
 * null is inbound; outbound entry IDs are only unique within one session. */
export function acceptReceipt(state: Registry, sessionId: string | null, id: string, displaced?: string): boolean {
  const fingerprint = (value: string) => digest(JSON.stringify([sessionId, value]));
  const incoming = fingerprint(id);
  if (readBucket(state, incoming.slice(0, 2)).includes(incoming)) return false;
  if (displaced === undefined) return true;

  const old = fingerprint(displaced);
  const key = old.slice(0, 2);
  const ids = readBucket(state, key);
  if (ids.includes(old)) return true;
  ids.push(old);
  const archive = state.archive ??= {};
  if (ids.length <= 8) {
    archive[key] = ids;
  } else {
    // Write the inactive slot first. Only the atomic registry replacement
    // publishes the pointer and evicts the hot ID. A crash leaves the old
    // registry and every page it references intact, with no claim to replay.
    const previous = archive[key];
    const slot = previous && !Array.isArray(previous) && previous.slot === 0 ? 1 : 0;
    const body = JSON.stringify(ids);
    writePrivateFileAtomicSync(pagePath(state, key, slot), body);
    archive[key] = { slot, checksum: digest(body) };
  }
  return true;
}
