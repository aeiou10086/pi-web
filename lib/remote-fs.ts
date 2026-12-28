import { existsSync, lstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
import { hasParentDirectorySegment } from "./path-security";
import { samePath } from "./paths";
import { isRemoteStoragePath, remoteStorageRoot } from "./remote-storage";
import {
  buildRemoteWorkspaceKey, normalizePosixPath, parseSshCommand, quotePosixShellArg, readRemoteWorkspaceSidecar,
  remoteAnchorDir, runRemoteCommand, sameSshIdentity, type RemoteWorkspace, type ResolvedSshTarget,
} from "./remote-workspace";
import { getSessionEntries, listAllSessions, readSessionHeader } from "./session-reader";
import { remoteFromEntries, remoteSessionState } from "./remote-session";
import type { SessionEntry, SessionInfo } from "./types";
import { decodeTextPreviewChunk } from "./text-preview";

export interface RemoteFsTarget {
  target: ResolvedSshTarget;
  remotePath: string;
}

export class RemoteIoError extends Error {
  constructor(readonly status = 403, message = "Remote workspace access denied") {
    super(message);
  }
}

// The latest route and the session's own descriptor must agree with its pin,
// whether the SDK has written the first message yet or not.
function checkedBinding(entries: readonly SessionEntry[], pin: RemoteWorkspace) {
  const stored = remoteFromEntries(entries);
  const state = remoteSessionState(entries)?.data as {
    version?: unknown; connected?: unknown; routeRemoteTools?: unknown; command?: unknown; cwd?: unknown;
  } | undefined;
  if (!stored || stored.workspaceKey !== pin.workspaceKey || stored.cwd !== pin.cwd
    || !sameSshIdentity(stored.command, pin.command)
    || state?.version !== 1 || state.connected !== true || state.routeRemoteTools !== true
    || !sameSshIdentity(state.command, stored.command)
    || typeof state.cwd !== "string" || !state.cwd.startsWith("/") || state.cwd.includes("\0")) {
    throw new RemoteIoError();
  }
  return stored;
}

async function catalogueSource(id: string): Promise<SessionInfo | undefined> {
  if (!id.trim()) throw new RemoteIoError();
  const byId = (s: SessionInfo) => s.id === id;
  const matches = (await listAllSessions()).filter(byId);
  if (matches.length > 1) throw new RemoteIoError();
  if (matches.length === 1) return matches[0];

  // The first flush can precede catalogue invalidation. Only a registered
  // session with a file warrants a refresh. Once seen, require its disk row.
  const file = globalThis.__piSessions?.get(id)?.sessionFile;
  if (!file || !existsSync(file)) return undefined;
  const refreshed = (await listAllSessions({ hydrate: true })).filter(byId);
  if (refreshed.length !== 1 || !samePath(refreshed[0].path, file)) throw new RemoteIoError();
  return refreshed[0];
}

// A catalogue row can inherit another session's descriptor. Always re-read
// its own file; a failed disk check must never fall back to a live wrapper.
function boundWorkspace(source: SessionInfo, anchor: string) {
  if (!source.remoteWorkspace || !samePath(source.cwd, anchor)) throw new RemoteIoError();
  const header = readSessionHeader(source.path);
  if (header?.id !== source.id || !samePath(header.cwd, anchor)) throw new RemoteIoError();
  return checkedBinding(getSessionEntries(source.path), source.remoteWorkspace);
}

// /name exposes a real id before the SDK creates its JSONL. Read the shared
// RPC registry without initializing rpc-manager in the file routes. Check
// liveness, ids and entries together, with no await between them.
function transientWorkspace(id: string, anchor: string) {
  const live = globalThis.__piSessions?.get(id);
  if (!live?.isAlive() || live.sessionId !== id || !live.remote || !samePath(live.cwd, anchor)) throw new RemoteIoError();
  const manager = live.inner.sessionManager;
  const header = manager.getHeader();
  const file = manager.getSessionFile();
  // isPersisted() means persistence is enabled, not that a flush happened.
  // Only the pinned SDK's explicit false distinguishes a new file from a
  // deleted one (even a reopened file with no messages). Fail closed on drift.
  if (manager.getSessionId() !== id || header?.type !== "session" || header.id !== id || !samePath(header.cwd, anchor)
    || !file || !samePath(file, live.sessionFile) || Reflect.get(manager, "flushed") !== false
    || lstatSync(file, { throwIfNoEntry: false })) throw new RemoteIoError();
  return checkedBinding(manager.getEntries(), live.remote);
}

async function boundRemoteAtAnchor(
  anchor: string, source: SessionInfo | undefined, sessionId?: string | null,
): Promise<{ target: ResolvedSshTarget; remote: RemoteWorkspace }> {
  const root = remoteStorageRoot();
  const [hash, ...rest] = relative(root, resolve(anchor)).split(sep);
  if (!/^[a-f0-9]{16}$/.test(hash) || rest.length || rest.some((p) => p.includes("\\"))) throw new RemoteIoError();
  // A workspace key does not encode the SSH identity file. A later picker
  // choice can replace the sidecar without changing the anchor. A request
  // naming an existing conversation must not silently adopt that change.
  const descriptor = join(anchor, "remote-workspace.json");
  try {
    if (!lstatSync(root).isDirectory() || !lstatSync(anchor).isDirectory()) throw new RemoteIoError();
    const sidecar = lstatSync(descriptor, { throwIfNoEntry: false });
    if (sidecar && !sidecar.isFile()) throw new RemoteIoError();
    // Only persisted legacy sessions can predate the sidecar.
    if (sessionId != null && !source && !sidecar) throw new RemoteIoError();
    const bound = sessionId == null ? undefined
      : source ? boundWorkspace(source, anchor) : transientWorkspace(sessionId, anchor);
    const remote = sidecar ? readRemoteWorkspaceSidecar(anchor)
      : bound ?? (await listAllSessions()).find((s) => s.remoteWorkspace && samePath(s.cwd, anchor))?.remoteWorkspace;
    if (bound && (!sameSshIdentity(bound.command, remote?.command)
      || bound.workspaceKey !== remote?.workspaceKey || bound.cwd !== remote.cwd)) throw new RemoteIoError();
    if (!remote || !samePath(remoteAnchorDir(remote.workspaceKey), anchor)) throw new RemoteIoError();
    const target = parseSshCommand(remote.command);
    if (!target || target.host.toLowerCase() !== remote.host.toLowerCase()
      || !remote.cwd.startsWith("/") || /[\\\0]/.test(remote.cwd)
      || remote.cwd.split("/").some((p) => p === "." || p === "..")
      || buildRemoteWorkspaceKey(target.host, target.port, target.username, remote.cwd) !== remote.workspaceKey) {
      throw new RemoteIoError();
    }
    return { target, remote };
  } catch {
    throw new RemoteIoError();
  }
}

async function resolveAbsoluteRemoteFile(
  localPath: string, sessionId: string, source: SessionInfo | undefined,
): Promise<RemoteFsTarget> {
  if (!localPath.startsWith("/") || localPath.startsWith("//") || localPath.includes("\\") || localPath.includes("\0")
    || hasParentDirectorySegment(localPath) || localPath.split("/").some((p) => p === "." || p === "..")) {
    throw new RemoteIoError();
  }
  const normalized = normalizePosixPath(localPath);
  let anchor = source && isRemoteStoragePath(source.cwd) ? source.cwd : undefined;
  if (!anchor) {
    const live = globalThis.__piSessions?.get(sessionId);
    if (!live?.isAlive() || !live.remote || !live.cwd || !isRemoteStoragePath(live.cwd)) throw new RemoteIoError();
    anchor = live.cwd;
  }
  const { target, remote } = await boundRemoteAtAnchor(anchor, source, sessionId);
  const cwd = remote.cwd.replace(/\/+$/, "") || "/";
  // A remote transcript may show artifacts in the model's sandbox folder or an
  // absolute path inside its own workspace. Everything else stays anchor-only.
  const allowed = normalized === remote.cwd || normalized.startsWith(`${cwd}/`)
    || normalized === "/mnt/data" || normalized.startsWith("/mnt/data/");
  if (!allowed) throw new RemoteIoError();
  return { target, remotePath: normalized };
}

/** Only a genuinely local request returns null. The client supplies a virtual
 * path, never the SSH destination. A saved, server-derived anchor is its own
 * remote grant, NOT a local file root (even before the first session exists). */
export async function resolveRemoteFile(localPath: string, sessionId?: string | null): Promise<RemoteFsTarget | null> {
  const source = sessionId == null ? undefined : await catalogueSource(sessionId);
  if (!isRemoteStoragePath(localPath)) {
    if (sessionId != null && (!source || source.remoteWorkspace
      || source.projectKey?.startsWith("remote:") || isRemoteStoragePath(source.cwd))) {
      return resolveAbsoluteRemoteFile(localPath, sessionId, source);
    }
    return null;
  }
  if (hasParentDirectorySegment(localPath) || localPath.includes("\0")) throw new RemoteIoError();
  const root = remoteStorageRoot();
  const [hash, ...parts] = relative(root, resolve(localPath)).split(sep);
  if (!/^[a-f0-9]{16}$/.test(hash) || parts.some((p) => p.includes("\\"))) throw new RemoteIoError();
  const anchor = join(root, hash);
  const { target, remote } = await boundRemoteAtAnchor(anchor, source, sessionId);
  const remotePath = parts.length ? `${remote.cwd.replace(/\/+$/, "")}/${parts.join("/")}` : remote.cwd;
  return { target, remotePath };
}

// One SSH call per listing or chunk. Walk with directory descriptors, never
// check a link and then reopen its path. Isolated Python ignores PYTHONPATH,
// site packages and the project's working directory. No shell fallback.
const READER = `
import base64, json, os, stat, sys
op, path, offset, length = sys.argv[1:]
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
try:
    fd = os.open('/', flags | os.O_DIRECTORY)
    parts = [p for p in path.split('/') if p]
    for i, part in enumerate(parts):
        if part in ('.', '..'): sys.exit(3)
        directory = i + 1 < len(parts) or op == 'list'
        child = os.open(part, flags | (os.O_DIRECTORY if directory else 0), dir_fd=fd)
        os.close(fd)
        fd = child
    info = os.fstat(fd)
    folder = stat.S_ISDIR(info.st_mode)
    if not folder and not stat.S_ISREG(info.st_mode): sys.exit(3)
    data = dict(isDirectory=folder, isFile=not folder, size=0 if folder else info.st_size)
    if op == 'list':
        with os.scandir(fd) as items:
            data['entries'] = [[e.name, e.is_dir(follow_symlinks=False)] for e in items
                if e.is_dir(follow_symlinks=False) or e.is_file(follow_symlinks=False)]
    if op == 'read' and not folder and int(offset) <= info.st_size:
        def chunk(n, pos):
            return base64.b64encode(os.pread(fd, n, pos)).decode('ascii')
        data.update(header=chunk(2, 0), bytes=chunk(int(length), int(offset)))
    print(json.dumps(data, ensure_ascii=True))
except FileNotFoundError:
    sys.exit(4)
except OSError:
    sys.exit(3)
`;

export interface RemoteStat { isDirectory: boolean; isFile: boolean; size: number }
export interface RemoteFileEntry { name: string; isDir: boolean; size: number; modified: string }
interface Reply extends RemoteStat { entries?: unknown[]; header?: string; bytes?: string }

function failed(): never {
  throw new RemoteIoError(502, "Remote file request failed");
}

async function request(target: ResolvedSshTarget, path: string, op: "list" | "stat" | "read", signal?: AbortSignal, offset = 0, length = 0): Promise<Reply> {
  if (!path.startsWith("/") || path.includes("\0")) throw new RemoteIoError();
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > TEXT_PREVIEW_MAX_BYTES + 1) {
    throw new RemoteIoError(400, "Invalid text preview range");
  }
  const command = `python3 -I -S -c ${quotePosixShellArg(READER)} ${op} ${quotePosixShellArg(path)} ${offset} ${length}`;
  const limit = new AbortController();
  const signals = [AbortSignal.timeout(30_000), limit.signal];
  if (signal) signals.push(signal);
  // The transport collects stdout and stderr. Bound both, including a noisy
  // login banner or an unexpectedly large directory, and never parse a prefix.
  let received = 0;
  const result = await runRemoteCommand(target, command, {
    signal: AbortSignal.any(signals),
    onData(chunk) {
      received += chunk.length;
      if (received > (op === "list" ? 16 * 1024 * 1024 : 2 * TEXT_PREVIEW_MAX_BYTES)) limit.abort();
    },
  }).catch(failed);
  if (result.code === 127) throw new RemoteIoError(501, "Remote file browsing requires Python 3");
  if (result.code === 4) throw new RemoteIoError(404, "Not found");
  if (result.code === 3) throw new RemoteIoError();
  if (result.code !== 0) failed();
  let reply: Reply;
  try { reply = JSON.parse(result.stdout); } catch { failed(); }
  if (!reply || typeof reply.isFile !== "boolean" || reply.isDirectory !== !reply.isFile
    || !Number.isSafeInteger(reply.size) || reply.size < 0) failed();
  return reply;
}

export async function remoteStat(target: ResolvedSshTarget, path: string, signal?: AbortSignal): Promise<RemoteStat | null> {
  try {
    return await request(target, path, "stat", signal);
  } catch (error) {
    if (error instanceof RemoteIoError && error.status === 404) return null;
    throw error;
  }
}

export async function remoteListDir(target: ResolvedSshTarget, path: string, signal?: AbortSignal): Promise<RemoteFileEntry[]> {
  const { entries, isDirectory } = await request(target, path, "list", signal);
  if (!isDirectory || !Array.isArray(entries)) failed();
  return entries.flatMap((entry) => {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "boolean") failed();
    const [name, isDir] = entry;
    // Only single, round-trippable names can become a child URL.
    if (!name || name === "." || name === ".." || /[\\/\0]/.test(name) || Buffer.from(name).toString() !== name) return [];
    return [{ name, isDir, size: 0, modified: "" }];
  });
}

async function readRange(target: ResolvedSshTarget, path: string, offset: number, length: number, signal?: AbortSignal) {
  const reply = await request(target, path, "read", signal, offset, length);
  if (!reply.isFile) throw new RemoteIoError(400, "Not a file");
  if (offset > reply.size) throw new RemoteIoError(400, "Invalid text preview offset");
  if (typeof reply.bytes !== "string" || typeof reply.header !== "string") failed();
  const buffer = Buffer.from(reply.bytes, "base64");
  const header = Buffer.from(reply.header, "base64");
  if (buffer.length !== Math.min(length, reply.size - offset) || header.length !== Math.min(2, reply.size)
    || buffer.toString("base64") !== reply.bytes || header.toString("base64") !== reply.header) failed();
  return { buffer, header, size: reply.size };
}

export async function remoteReadBounded(target: ResolvedSshTarget, path: string, offset: number, length: number): Promise<Buffer> {
  return (await readRange(target, path, offset, length)).buffer;
}

export async function remoteTextPreview({ target, remotePath }: RemoteFsTarget, offset: number, signal?: AbortSignal) {
  const { buffer, header, size } = await readRange(target, remotePath, offset, TEXT_PREVIEW_MAX_BYTES + 1, signal);
  return { ...decodeTextPreviewChunk(buffer, header, size, offset), size };
}

/** Read a bounded remote binary file in bounded SSH calls. Never follows a symlink. */
export async function remoteReadBytes({ target, remotePath }: RemoteFsTarget, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RemoteIoError(400, "Invalid remote file limit");
  const stat = await remoteStat(target, remotePath, signal);
  if (!stat) throw new RemoteIoError(404, "Not found");
  if (!stat.isFile) throw new RemoteIoError(400, "Not a file");
  if (stat.size > maxBytes) throw new RemoteIoError(413, "Remote file too large");
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < stat.size;) {
    const part = await readRange(target, remotePath, offset, Math.min(TEXT_PREVIEW_MAX_BYTES, stat.size - offset), signal);
    if (part.size !== stat.size || part.buffer.length === 0) throw new RemoteIoError(409, "Remote file changed during read");
    chunks.push(part.buffer);
    offset += part.buffer.length;
  }
  return Buffer.concat(chunks, stat.size);
}
