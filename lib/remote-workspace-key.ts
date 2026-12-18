/** Shared with the browser: no Node or coding-agent imports. */
export const REMOTE_IDENTITY_PREFIX = "remote:ssh:";

export interface ParsedRemoteWorkspaceKey {
  kind: "ssh";
  host: string;
  port: number;
  username: string;
  workspacePath: string;
}

/** The path can contain colons, and an IPv6 host can too. */
export function parseRemoteWorkspaceKey(identity: string): ParsedRemoteWorkspaceKey | null {
  if (!identity.startsWith(REMOTE_IDENTITY_PREFIX)) return null;
  const pathStart = identity.indexOf(":/", REMOTE_IDENTITY_PREFIX.length);
  if (pathStart < 0) return null;
  const authority = identity.slice(REMOTE_IDENTITY_PREFIX.length, pathStart);
  const parts = /^([^/\s]+):(\d+):([^/:\s]+)$/.exec(authority);
  if (!parts) return null;
  const [, host, rawPort, username] = parts;
  const port = Number(rawPort);
  if (port < 1 || port > 65_535) return null;
  return { kind: "ssh", host, port, username, workspacePath: identity.slice(pathStart + 1) };
}

// A routing hint only. The server verifies the anchor against the workspace key.
export function looksLikeRemotePath(path: string): boolean {
  return path.startsWith("remote:") || /(?:^|[/\\])remote-workspaces(?:[/\\]|$)/i.test(path);
}

export function isRemoteWorkspaceKey(identity: string): boolean {
  return parseRemoteWorkspaceKey(identity) !== null;
}
