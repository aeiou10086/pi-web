import { lstatSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "./types";
import { refusal } from "./errors";
import {
  buildRemoteWorkspaceKey, createRemoteBashOperations, isRemoteAnchorDir,
  parseRemoteWorkspaceData, parseSshCommand, readRemoteWorkspaceSidecar, sameSshIdentity,
  remoteAnchorDir, remoteWorkspaceSessionSeeds, REMOTE_SESSION_STATE_ENTRY_TYPE,
  REMOTE_WORKSPACE_ENTRY_TYPE, type RemoteWorkspace,
} from "./remote-workspace";
import { looksLikeRemotePath } from "./remote-workspace-key";
import { resolvesToRemoteStorage } from "./remote-storage";

function invalid(): never {
  throw refusal("Missing or inconsistent SSH workspace metadata. Reopen the workspace from the SSH picker.", 409);
}

/** Metadata is a routing decision, not just a label. Cross-check the SSH destination too. */
export function checkedRemote(value: unknown): RemoteWorkspace {
  const remote = parseRemoteWorkspaceData(value);
  if (!remote || !remote.cwd.startsWith("/") || remote.cwd.includes("\0")) return invalid();
  const target = parseSshCommand(remote.command);
  if (!target || buildRemoteWorkspaceKey(target.host, target.port, target.username, remote.cwd) !== remote.workspaceKey
    || target.host.toLowerCase() !== remote.host.toLowerCase()) return invalid();
  return remote;
}

export function remoteForAnchor(cwd: string): RemoteWorkspace | undefined {
  const path = resolve(cwd);
  if (!isRemoteAnchorDir(path)) {
    if (looksLikeRemotePath(cwd) || looksLikeRemotePath(path) || resolvesToRemoteStorage(cwd)) return invalid();
    return undefined;
  }
  const remote = checkedRemote(readRemoteWorkspaceSidecar(path));
  if (remoteAnchorDir(remote.workspaceKey) !== path) return invalid();
  return { ...remote, anchorDir: path };
}

export function newSessionWorkspace(requested: unknown, input?: unknown) {
  const explicit = input === undefined ? undefined : checkedRemote(input);
  const cwd = explicit ? remoteAnchorDir(explicit.workspaceKey) : requested;
  if (!cwd || typeof cwd !== "string") throw refusal("cwd is required", 400);
  if (explicit && requested !== undefined && requested !== explicit.workspaceKey && requested !== cwd) return invalid();
  // /remote/validate writes the authoritative record. Never take an anchor path or
  // a replacement SSH command from a browser request.
  const remote = remoteForAnchor(cwd);
  if (explicit && (!remote || remote.workspaceKey !== explicit.workspaceKey || !sameSshIdentity(remote.command, explicit.command))) return invalid();
  return { cwd: remote?.anchorDir ?? cwd, remote };
}

function latest(entries: readonly SessionEntry[], type: string) {
  return entries.findLast((entry) => entry.type === "custom" && entry.customType === type);
}

export function remoteFromEntries(entries: readonly SessionEntry[]) {
  const entry = latest(entries, REMOTE_WORKSPACE_ENTRY_TYPE);
  return entry?.type === "custom" ? checkedRemote(entry.data) : undefined;
}

export function remoteSessionState(entries: readonly SessionEntry[]) {
  const entry = latest(entries, REMOTE_SESSION_STATE_ENTRY_TYPE);
  return entry?.type === "custom" ? entry : undefined;
}

/** Native pi-ssh-remote state is enough for a temporary local-session SSH
 * connection. Unlike picker workspaces it has no anchor or pin. Only the
 * active branch matters: the extension restores its latest state on reload. */
export function nativeSshState(entries: readonly SessionEntry[]) {
  const entry = latest(entries, REMOTE_SESSION_STATE_ENTRY_TYPE);
  if (!entry || entry.type !== "custom" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return undefined;
  const data = entry.data as Record<string, unknown>;
  if (data.version !== 1) return undefined;
  if (data.connected === false) return Object.keys(data).length === 2 ? { connected: false as const } : undefined;
  if (data.connected !== true || typeof data.command !== "string" || /[\r\n\0]/.test(data.command)
    || !parseSshCommand(data.command) || typeof data.cwd !== "string" || !data.cwd.startsWith("/")
    || data.cwd.includes("\0") || typeof data.routeRemoteTools !== "boolean"
    || (data.forwards !== undefined && (!Array.isArray(data.forwards)
      || !data.forwards.every((value) => typeof value === "string" && !/[\r\n\0]/.test(value))))) return undefined;
  return { connected: true as const, command: data.command, cwd: data.cwd, routeRemoteTools: data.routeRemoteTools };
}

export function nativeSshToolRouting(entries: readonly SessionEntry[]): boolean {
  const state = nativeSshState(entries);
  return state?.connected === true && state.routeRemoteTools;
}

/** Explicit recovery only. A legacy remote connect could leave another host
 * selected. Never let a normal start, a disconnect, or a changed key opt in.
 * The caller only confirms the pinned target; no input is used as SSH state. */
export function confirmedSshRestoreSeed(manager: SessionManager, expected: Record<string, unknown>) {
  const entries = manager.getEntries();
  const state = remoteSessionState(entries);
  const stored = remoteFromEntries(entries);
  if (!state || !stored || expected.leafId !== manager.getLeafId() || expected.stateId !== state.id
    || expected.workspaceKey !== stored.workspaceKey || expected.workspaceCommand !== stored.command) return invalid();
  const cwd = remoteAnchorDir(stored.workspaceKey);
  if (normalize(manager.getCwd()) !== cwd || !lstatSync(dirname(cwd), { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(join(cwd, "remote-workspace.json"), { throwIfNoEntry: false })?.isFile()) return invalid();
  const anchor = remoteForAnchor(cwd);
  if (!anchor || anchor.workspaceKey !== stored.workspaceKey || anchor.cwd !== stored.cwd
    || !sameSshIdentity(anchor.command, stored.command)) return invalid();
  const branch = manager.getBranch();
  const descriptor = latest(entries, REMOTE_WORKSPACE_ENTRY_TYPE);
  const initial = branch.find((e) => e.type === "custom" && e.customType === REMOTE_SESSION_STATE_ENTRY_TYPE);
  const seed = initial?.type === "custom" ? initial.data as { command?: unknown; cwd?: unknown } : undefined;
  if (!seed || seed.cwd !== stored.cwd || !sameSshIdentity(seed.command, stored.command)
    || remoteSessionState(branch)?.id !== state.id || latest(branch, REMOTE_WORKSPACE_ENTRY_TYPE)?.id !== descriptor?.id) return invalid();
  const data = state.data as Partial<{ version: number; connected: boolean; routeRemoteTools: boolean; command: string }> | null;
  const from = typeof data?.command === "string" && parseSshCommand(data.command);
  const to = parseSshCommand(stored.command);
  if (data?.version !== 1 || data.connected !== true || data.routeRemoteTools !== true || !from || !to
    || from.host.toLowerCase() === to.host.toLowerCase() || from.username !== to.username
    || from.port !== to.port || from.identityFile !== to.identityFile) return invalid();
  const restored = remoteWorkspaceSessionSeeds(stored).find(e => e.customType === REMOTE_SESSION_STATE_ENTRY_TYPE);
  if (!restored) return invalid();
  return restored;
}

/** Called before the resource loader or any session_start hook. Also covers a
 * branch/fork that predates one or both seeds, and an unflushed tool rebuild. */
export function seedRemoteSession(
  manager: SessionManager, requested?: RemoteWorkspace, carriedState?: ReturnType<typeof remoteSessionState>,
) {
  const cwd = manager.getCwd();
  const entries = manager.getEntries();
  const stored = remoteFromEntries(entries);
  const state = remoteSessionState(entries);
  const remote = stored ?? (requested ? checkedRemote(requested) : remoteForAnchor(cwd));
  if (!remote) {
    // A local conversation may use pi-ssh-remote temporarily. The extension
    // reads only the active branch: a connected native state must reach startup
    // (with guarded tools), and its exact disconnect may return to local tools.
    const branchState = remoteSessionState(manager.getBranch());
    if (branchState && !nativeSshState([branchState])) return invalid();
    return undefined;
  }
  if (remoteAnchorDir(remote.workspaceKey) !== normalize(cwd)
    || (requested && (requested.workspaceKey !== remote.workspaceKey || !sameSshIdentity(requested.command, remote.command)))) return invalid();
  // session_start can reconnect before the first tool call. Check the saved
  // destination before letting the extension read it, not just at dispatch.
  const data = (state ?? carriedState)?.data as { command?: unknown } | null;
  if (data?.command !== undefined && !sameSshIdentity(data.command, remote.command)) return invalid();
  for (const seed of remoteWorkspaceSessionSeeds(remote)) {
    const isWorkspace = seed.customType === REMOTE_WORKSPACE_ENTRY_TYPE;
    if (isWorkspace ? !stored : !state) {
      manager.appendCustomEntry(seed.customType, !isWorkspace && carriedState ? carriedState.data : seed.data);
    }
  }
  return remote;
}

/** A disconnect or routing opt-out never means "use the server instead". */
export function remoteSessionOperations(remote: RemoteWorkspace, entries: readonly SessionEntry[]) {
  const state = remoteSessionState(entries)?.data as Partial<{
    command: string; connected: boolean; routeRemoteTools: boolean; cwd: string;
  }> | undefined;
  if (!state || state.connected !== true || state.routeRemoteTools !== true
    || typeof state.cwd !== "string" || !state.cwd.startsWith("/") || state.cwd.includes("\0")) {
    throw refusal("SSH workspace is disconnected or remote routing is disabled.", 409);
  }
  const target = parseSshCommand(remote.command);
  if (!target || (state.command !== undefined && !sameSshIdentity(state.command, remote.command))) return invalid();
  return createRemoteBashOperations(target, state.cwd);
}
