import { open, stat, type FileHandle } from "fs/promises";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { sessionPathKey } from "./session-path";
import { readSideRelation } from "./side-session";
import { readSubagentRun, SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } from "./subagents";
import type { ScannedSessionInfo } from "./session-list-scanner";
import type { SessionEntry, SessionInfo } from "./types";

type FileRelation = Exclude<SessionInfo["relation"], { kind: "fork" } | undefined>;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 256 * 1024;

async function readRange(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, start + offset);
    if (!bytesRead) throw new Error("Session truncated during relation probe");
    offset += bytesRead;
  }
  return buffer;
}

function customEntry(line: string) {
  try {
    const entry = JSON.parse(line) as SessionEntry;
    return entry?.type === "custom" ? entry : undefined;
  } catch {
    return undefined;
  }
}

async function readSessionRelationEntries(file: FileHandle, size: number): Promise<SessionEntry[]> {
  // Side chats and subagents both put their metadata on the second line.
  const limit = Math.min(size, HEAD_BYTES);
  let head = await readRange(file, 0, Math.min(limit, 4096));
  const first = head.indexOf(10);
  if (head.length < limit && (first < 0 || head.indexOf(10, first + 1) < 0)) {
    head = Buffer.concat([head, await readRange(file, head.length, limit - head.length)]);
  }
  const lines = head.toString("utf8").split("\n", 3);
  if (lines.length < 2 || (lines.length === 2 && head.length < size)) return [];
  const meta = customEntry(lines[1]);
  if (!meta) return [];
  if (meta.customType !== SUBAGENT_META_TYPE) return [meta];

  // Only the newest lifecycle entry matters. Read one extra byte so a
  // complete line starting exactly on the tail boundary survives.
  const start = Math.max(0, size - TAIL_BYTES - 1);
  const tail = head.length === size ? head : await readRange(file, start, size - start);
  const tailLines = tail.toString("utf8").split("\n");
  for (let i = tailLines.length - 1; i >= (size > TAIL_BYTES ? 1 : 2); i--) {
    if ((tailLines.length - i) % 256 === 0) await yieldToLoop();
    if (!tailLines[i]) continue;
    const entry = customEntry(tailLines[i]);
    if (entry && (entry.customType === SUBAGENT_RESULT_TYPE || entry.customType === SUBAGENT_STATUS_TYPE)) {
      return [meta, entry];
    }
  }
  return [meta];
}

async function probe(row: ScannedSessionInfo, size: number): Promise<FileRelation | null> {
  const file = await open(row.path, "r");
  try {
    const entries = await readSessionRelationEntries(file, size);
    const run = readSubagentRun(entries, row.id, row.path);
    if (run) {
      const { parentSessionId, profile, description, status } = run;
      // Retain neither the task/result nor slices of the JSONL buffers.
      return structuredClone({ kind: "subagent", parentSessionId, profile, description, status });
    }
    const side = readSideRelation(entries);
    return side && structuredClone({ kind: "side", ...side });
  } finally {
    await file.close();
  }
}

// Summary and hydration have different scanner rows for the same file. Keep
// just the file-derived projection (including null for ordinary forks), never
// the origin id resolved from today's catalogue or the runtime display status.
const cache = new Map<string, { fingerprint: string; relation: FileRelation | null; chars: number }>();
let cachedChars = 0;
const MAX_ENTRIES = 8192;
const MAX_CHARS = 4 * 1024 * 1024;

function forget(key: string) {
  cachedChars -= cache.get(key)?.chars ?? 0;
  cache.delete(key);
}

async function identity(path: string) {
  const s = await stat(path, { bigint: true });
  return { fingerprint: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, size: Number(s.size) };
}

async function readRelation(row: ScannedSessionInfo, retry = true): Promise<FileRelation | null> {
  const key = sessionPathKey(row.path);
  try {
    const { fingerprint, size } = await identity(row.path);
    const cached = cache.get(key);
    if (cached?.fingerprint === fingerprint) {
      cache.delete(key);
      cache.set(key, cached);
      return cached.relation;
    }
    const relation = await probe(row, size);
    // Check the path, not the descriptor: a rename can replace an open file.
    if ((await identity(row.path)).fingerprint !== fingerprint) {
      return retry ? await readRelation(row, false) : null;
    }
    const chars = key.length + fingerprint.length + (relation?.parentSessionId.length ?? 0)
      + (relation?.kind === "subagent" ? relation.profile.length + relation.description.length + relation.status.length : 0);
    forget(key);
    cache.set(key, { fingerprint, relation, chars });
    cachedChars += chars;
    while (cache.size > MAX_ENTRIES || cachedChars > MAX_CHARS) forget(cache.keys().next().value!);
    return relation;
  } catch {
    // A failed read is not a cached fork.
    forget(key);
    return null;
  }
}

/** Bound open files and concurrent decodes without changing scanner order. */
export async function readSessionRelations(rows: readonly ScannedSessionInfo[]) {
  const relations = new Array<FileRelation | null>(rows.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index];
      if (row.parentSessionPath) relations[index] = await readRelation(row);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, worker));
  return relations;
}
