import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize as normalizePath } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { parseRemoteWorkspaceKey, REMOTE_IDENTITY_PREFIX } from "./remote-workspace-key";
import { quoteShellWord, splitShellWords } from "./shell-words";

export { isRemoteWorkspaceKey, parseRemoteWorkspaceKey, type ParsedRemoteWorkspaceKey } from "./remote-workspace-key";

/**
 * Remote workspace support for pi-web (Option A).
 *
 * A "remote workspace" is a stable string identity that the session layer can
 * persist and the UI can render as a first-class workspace entry, while the
 * agent's bash/read/write/edit tools are routed over SSH by the
 * pi-ssh-remote extension.
 *
 * Identity format (mirrors ZCode's proven `remote:ssh:...` scheme):
 *   remote:ssh:<host>:<port>:<username>:<posixPath>
 * The path is POSIX-normalized and always starts with "/". Authority segments
 * (host/port/username) never contain "/".
 */

const DEFAULT_SSH_PORT = 22;

/** Custom session-entry type the pi-ssh-remote extension scans to auto-connect. */
export const REMOTE_SESSION_STATE_ENTRY_TYPE = "pi-ssh-remote-state";
/** Custom session-entry type pi-web writes so the UI can label/gate remote workspaces. */
export const REMOTE_WORKSPACE_ENTRY_TYPE = "pi-web-remote-workspace";

export interface ResolvedSshTarget {
  host: string;
  port: number;
  username: string;
  identityFile?: string;
}

export interface RemoteWorkspace {
  /** Stable identity, e.g. `remote:ssh:172.18.80.108:22:root:/root`. */
  workspaceKey: string;
  /** Human-readable label, e.g. `root@172.18.80.108:/root`. */
  label: string;
  /** Explicit ssh command handed to the pi-ssh-remote extension. */
  command: string;
  /** Remote POSIX path (the agent's working directory). */
  cwd: string;
  host: string;
  port: number;
  username: string;
  identityFile?: string;
  /** Local anchor directory holding this workspace's session files (server-computed). */
  anchorDir?: string;
}

export interface RemoteConnectInput {
  /** ssh_config Host alias — resolved via `ssh -G` for fields not supplied explicitly. */
  alias?: string;
  host?: string;
  port?: number;
  username?: string;
  /** Local private key path; defaults to the first existing default key. */
  identityFile?: string;
  /** Remote POSIX working directory. */
  cwd: string;
}

export function normalizePosixPath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
  const trimmed = normalized.replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "/";
}

export function buildRemoteWorkspaceKey(
  host: string,
  port: number | undefined,
  username: string,
  cwd: string,
): string {
  return `${REMOTE_IDENTITY_PREFIX}${host.trim().toLowerCase()}:${port ?? DEFAULT_SSH_PORT}:${username.trim()}:${normalizePosixPath(cwd)}`;
}

export function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function expandHomeToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function resolveDefaultIdentityFile(): string | undefined {
  for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
    const candidate = join(homedir(), ".ssh", name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function toValidPort(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
}

/** Runs `ssh -G -F ~/.ssh/config -o BatchMode=yes <alias>` and parses the effective options. */
export function resolveSshConfigAlias(
  alias: string,
  configPath = join(homedir(), ".ssh", "config"),
): Promise<Partial<ResolvedSshTarget>> {
  return new Promise((resolvePromise) => {
    if (!alias || alias.startsWith("-") || !existsSync(configPath)) {
      resolvePromise({});
      return;
    }
    const child = spawn(
      "ssh",
      ["-G", "-F", configPath, "-o", "BatchMode=yes", alias],
      { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, SSH_ASKPASS: "", DISPLAY: "" } },
    );
    let stdout = "";
    let finished = false;
    const finish = (result: Partial<ResolvedSshTarget>) => {
      if (finished) return;
      finished = true;
      resolvePromise(result);
    };
    const timeoutId = setTimeout(() => {
      child.kill();
      finish({});
    }, 5_000);
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
      if (stdout.length > 128_000) stdout = stdout.slice(0, 128_000);
    });
    child.on("error", () => {
      clearTimeout(timeoutId);
      finish({});
    });
    child.on("close", (code) => {
      clearTimeout(timeoutId);
      if (code !== 0) {
        finish({});
        return;
      }
      let host: string | undefined;
      let port: number | undefined;
      let username: string | undefined;
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^(\S+)\s+(.*)$/.exec(line.trim());
        if (!match) continue;
        const key = (match[1] ?? "").toLowerCase();
        const value = (match[2] ?? "").trim();
        if (key === "hostname" && !host && value) host = value;
        else if (key === "port" && port === undefined) port = toValidPort(value);
        else if (key === "user" && !username && value) username = value;
      }
      finish({
        ...(host ? { host } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(username ? { username } : {}),
      });
    });
  });
}

export function buildSshCommand(target: ResolvedSshTarget): string {
  const parts = ["ssh"];
  if (target.identityFile) parts.push("-i", quoteShellWord(target.identityFile));
  parts.push(`${target.username}@${target.host}`);
  if (target.port !== DEFAULT_SSH_PORT) parts.push("-p", String(target.port));
  return parts.join(" ");
}

export async function resolveRemoteTarget(input: RemoteConnectInput): Promise<ResolvedSshTarget> {
  const aliasResult = input.alias?.trim()
    ? await resolveSshConfigAlias(input.alias.trim())
    : {};
  const host = input.host?.trim() || aliasResult.host || input.alias?.trim();
  if (!host) throw new Error("SSH host is required");
  const port = input.port ?? aliasResult.port ?? DEFAULT_SSH_PORT;
  const username = input.username?.trim() || aliasResult.username || "root";
  if (!validTarget(host, username) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Invalid SSH target");
  }
  const identityFile =
    expandHomeToken(input.identityFile ?? "") ||
    (input.identityFile === undefined ? resolveDefaultIdentityFile() : undefined) ||
    undefined;
  return { host, port, username, ...(identityFile ? { identityFile } : {}) };
}

function validTarget(host: string, username: string): boolean {
  return !!host && !!username && !/^\-|[\s/@]/.test(host) && !/^\-|[\s/:]/.test(username);
}

/** Accept -p after the destination too: both existing endpoint writers emit it there. */
export function parseSshCommand(command: string): ResolvedSshTarget | undefined {
  const parsed = splitShellWords(command);
  if (!parsed.ok) return undefined;
  const tokens = parsed.words.map((word) => word.text);
  if (tokens[0] !== "ssh") return undefined;
  let identityFile: string | undefined;
  let port = DEFAULT_SSH_PORT;
  let username: string | undefined;
  let hostPart: string | undefined;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "-i" || token === "-p" || token === "-l") {
      const value = tokens[++index];
      if (!value) return undefined;
      if (token === "-i") {
        if (identityFile !== undefined) return undefined;
        // pi-ssh-remote resolves ~/ relative to the host user, not the
        // session cwd. Do not read keys or resolve arbitrary symlinks.
        identityFile = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
      }
      else if (token === "-l") username = value;
      else {
        const parsedPort = toValidPort(value);
        if (!parsedPort) return undefined;
        port = parsedPort;
      }
      continue;
    }
    if (token.startsWith("-") || hostPart !== undefined) return undefined;
    hostPart = token;
  }
  if (!hostPart) return undefined;
  const at = hostPart.lastIndexOf("@");
  if (at >= 0) {
    username = hostPart.slice(0, at);
    hostPart = hostPart.slice(at + 1);
  }
  username ??= "root";
  if (!validTarget(hostPart, username)) return undefined;
  return { host: hostPart, port, username, ...(identityFile ? { identityFile } : {}) };
}

/** Different versions of the picker and extension serialize -i and -p
 * differently. Never compare just the workspace key: it omits the key file. */
export function sameSshIdentity(left: unknown, right: unknown): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = parseSshCommand(left);
  const b = parseSshCommand(right);
  return !!a && !!b && a.host.toLowerCase() === b.host.toLowerCase()
    && a.port === b.port && a.username === b.username && a.identityFile === b.identityFile;
}

export async function resolveRemoteHome(target: ResolvedSshTarget): Promise<string> {
  const result = await runRemoteCommand(target, 'printf %s "$HOME"', { connectTimeoutSeconds: 12 });
  const home = result.stdout.trim();
  if (!home || !home.startsWith("/")) return "~";
  return home.replace(/\/+$/, "") || "/";
}

async function resolveRemoteCwdPath(target: ResolvedSshTarget, rawCwd: string): Promise<string> {
  const trimmed = rawCwd.trim();
  if (!trimmed || trimmed === "~") return resolveRemoteHome(target);
  if (trimmed.startsWith("~/")) {
    const home = await resolveRemoteHome(target);
    const rest = trimmed
      .slice(2)
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/^\/+|\/+$/g, "");
    return rest ? `${home}/${rest}` : home;
  }
  return normalizePosixPath(trimmed);
}

export async function buildRemoteWorkspaceFromCommand(command: string, cwd: string): Promise<RemoteWorkspace> {
  const target = parseSshCommand(command);
  if (!target) throw new Error("无法解析 SSH 命令，仅支持 ssh [-i key] [-p port] [-l user] user@host");
  const resolvedCwd = await resolveRemoteCwdPath(target, cwd || "~");
  const workspaceKey = buildRemoteWorkspaceKey(target.host, target.port, target.username, resolvedCwd);
  return {
    workspaceKey,
    label: `${target.username}@${target.host}:${resolvedCwd}`,
    command,
    cwd: resolvedCwd,
    ...target,
  };
}

export async function buildRemoteWorkspace(input: RemoteConnectInput): Promise<RemoteWorkspace> {
  const target = await resolveRemoteTarget(input);
  const cwd = await resolveRemoteCwdPath(target, input.cwd || "~");
  const workspaceKey = buildRemoteWorkspaceKey(target.host, target.port, target.username, cwd);
  return {
    workspaceKey,
    label: `${target.username}@${target.host}:${cwd}`,
    command: buildSshCommand(target),
    cwd,
    ...target,
  };
}

export interface SshRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a command on the remote via the system `ssh` binary (respects ~/.ssh/config + agent). */
export function runRemoteCommand(
  target: ResolvedSshTarget,
  remoteCommand: string,
  options: {
    connectTimeoutSeconds?: number;
    onData?: (data: Buffer) => void;
    /** Deliver stdout instead of keeping a second, unbounded copy of shell output. */
    streamStdout?: (data: Buffer) => void;
    signal?: AbortSignal;
  } = {},
): Promise<SshRunResult> {
  if (options.signal?.aborted) return Promise.resolve({ code: null, stdout: "", stderr: "" });
  return new Promise((resolvePromise) => {
    const args = [
      "-o", "BatchMode=yes",
      "-o", `ConnectTimeout=${options.connectTimeoutSeconds ?? 12}`,
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "LogLevel=ERROR",
    ];
    if (target.identityFile) args.push("-i", target.identityFile);
    if (target.port !== DEFAULT_SSH_PORT) args.push("-p", String(target.port));
    args.push(`${target.username}@${target.host}`, remoteCommand);

    const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ code, stdout, stderr });
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(null);
    };
    if (options.signal) {
      if (options.signal.aborted) { onAbort(); return; }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (options.streamStdout) options.streamStdout(buffer);
      else stdout += buffer.toString();
      options.onData?.(buffer);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderr += buffer.toString();
      options.onData?.(buffer);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

/** BashOperations backed by `ssh`, so `!command` shell commands run on the remote. */
export function createRemoteBashOperations(
  target: ResolvedSshTarget,
  remoteCwd: string,
): {
  exec: (
    command: string,
    cwd: string,
    options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
  ) => Promise<{ exitCode: number | null }>;
} {
  return {
    exec: async (command, _cwd, options) => {
      // Merge at the source: two SSH channels cannot recover the order of writes.
      // A failed cd must stop the whole script, including commands after a ';'.
      const remoteCommand = `exec 2>&1\ncd ${quotePosixShellArg(remoteCwd)} || exit $?\n${command}`;
      const result = await runRemoteCommand(target, remoteCommand, {
        signal: options.signal, streamStdout: options.onData,
      });
      // Only login/transport diagnostics go through the locale filter. User
      // output (including intentional whitespace and LC_ALL) is already sent.
      const diagnostic = stripLocaleNoise(result.stderr);
      if (diagnostic) options.onData(Buffer.from(diagnostic));
      return { exitCode: result.code };
    },
  };
}

function stripLocaleNoise(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .filter((line) => !/setlocale|LC_ALL|LC_CTYPE|cannot change locale/i.test(line))
    .join("\n")
    .trim();
}

export async function validateRemoteCwd(
  target: ResolvedSshTarget,
  cwd: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const remotePath = normalizePosixPath(cwd || "~");
  const result = await runRemoteCommand(
    target,
    `test -d ${quotePosixShellArg(remotePath)} && echo OK`,
  );
  if (result.code === 0 && result.stdout.trim() === "OK") {
    return { ok: true };
  }
  if (result.code === null) {
    return { ok: false, error: "SSH 无法执行：请确认 ssh 在 PATH 中" };
  }
  const cleanStderr = stripLocaleNoise(result.stderr);
  if (cleanStderr && /Permission denied|publickey|authentication/i.test(cleanStderr)) {
    return { ok: false, error: "SSH 认证失败：请检查用户名、私钥或 ssh-agent" };
  }
  const detail = cleanStderr || `exit ${result.code}`;
  return { ok: false, error: `远端目录不存在或不可访问：${remotePath}（${detail}）` };
}

/** Stable local anchor dir holding the session file for a remote workspace. */
export function remoteAnchorDir(workspaceKey: string): string {
  const hash = createHash("sha1").update(workspaceKey).digest("hex").slice(0, 16);
  return join(getAgentDir(), "remote-workspaces", hash);
}

export function ensureRemoteAnchorDir(workspaceKey: string): string {
  const dir = remoteAnchorDir(workspaceKey);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function remoteAnchorSidecarPath(anchorDir: string): string {
  return join(anchorDir, "remote-workspace.json");
}

/** True when a local path is exactly a remote anchor dir (`<agentDir>/remote-workspaces/<hash>`). */
export function isRemoteAnchorDir(localPath: string): boolean {
  const remoteRoot = join(getAgentDir(), "remote-workspaces");
  return dirname(normalizePath(localPath)) === remoteRoot;
}

/**
 * Persists the remote descriptor next to the anchor dir so the server can seed
 * sessions and route file access without relying on the client-side state
 * surviving every navigation/race.
 */
export function writeRemoteWorkspaceSidecar(remote: RemoteWorkspace): void {
  const anchorDir = ensureRemoteAnchorDir(remote.workspaceKey);
  const withAnchor = { ...remote, anchorDir };
  writePrivateFileAtomicSync(remoteAnchorSidecarPath(anchorDir), JSON.stringify(withAnchor, null, 2) + "\n");
}

export function readRemoteWorkspaceSidecar(anchorDir: string): RemoteWorkspace | null {
  if (!isRemoteAnchorDir(anchorDir)) return null;
  try {
    const parsed = JSON.parse(readFileSync(remoteAnchorSidecarPath(anchorDir), "utf8"));
    return parseRemoteWorkspaceData(parsed) ?? null;
  } catch {
    return null;
  }
}

/** Validates/normalizes a RemoteWorkspace read back from a session entry. */
export function parseRemoteWorkspaceData(value: unknown): RemoteWorkspace | undefined {
  if (!value || typeof value !== "object") return undefined;
  const data = value as Partial<RemoteWorkspace>;
  if (
    typeof data.workspaceKey !== "string"
    || typeof data.command !== "string" || !data.command.trim()
    || typeof data.cwd !== "string" || !data.cwd
  ) return undefined;
  // Old rows need only the key, command and cwd. Never accept a local path
  // as a remote key or take an anchor directory from the serialized data.
  const key = parseRemoteWorkspaceKey(data.workspaceKey);
  if (!key || key.workspacePath !== normalizePosixPath(data.cwd)) return undefined;
  const host = typeof data.host === "string" && data.host ? data.host : key.host;
  return {
    workspaceKey: data.workspaceKey,
    label: typeof data.label === "string" && data.label
      ? data.label
      : `${key.username}@${host}:${data.cwd}`,
    command: data.command,
    cwd: data.cwd,
    host,
    port: key.port,
    username: key.username,
    ...(typeof data.identityFile === "string" ? { identityFile: data.identityFile } : {}),
  };
}

/** Custom session entries seeded into a new session so remote routing starts at turn 0. */
export function remoteWorkspaceSessionSeeds(
  remote: RemoteWorkspace,
): Array<{ customType: string; data: unknown }> {
  return [
    {
      customType: REMOTE_SESSION_STATE_ENTRY_TYPE,
      data: { version: 1, connected: true, command: remote.command, cwd: remote.cwd, routeRemoteTools: true },
    },
    { customType: REMOTE_WORKSPACE_ENTRY_TYPE, data: remote },
  ];
}
