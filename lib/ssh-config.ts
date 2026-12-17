import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Lightweight reader for `~/.ssh/config`.
 *
 * pi-web uses it to surface ssh_config hosts as one-click endpoints in the
 * remote directory picker, next to the endpoints saved by the pi-ssh-remote
 * extension. We intentionally implement the subset of ssh_config that matters
 * for endpoint discovery (Host / HostName / User / Port / IdentityFile /
 * Include) instead of shelling out to `ssh -G` for every alias, so the list
 * stays fast and reflects edits to the config file on every request.
 */

const DEFAULT_SSH_PORT = 22;
const MAX_INCLUDE_DEPTH = 8;

export interface SshConfigHost {
  /** Host alias exactly as written in the config file. */
  alias: string;
  /** Effective hostname (HostName, falling back to the alias). */
  host: string;
  port: number;
  /** Effective user (config User, falling back to the local username like ssh does). */
  username: string;
  identityFile?: string;
}

interface HostOptions {
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

interface ParsedLine {
  keyword: string;
  value: string;
}

/** Splits a config value into words, honouring single/double quotes. */
function splitWords(value: string): string[] {
  const words = value.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) ?? [];
  return words.map(stripQuotes).filter((word) => word.length > 0);
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseConfigLine(line: string): ParsedLine | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*)?(.*)$/.exec(trimmed);
  if (!match) return undefined;
  return { keyword: (match[1] ?? "").toLowerCase(), value: (match[2] ?? "").trim() };
}

function parsePort(value: string): number | undefined {
  const port = Number.parseInt(stripQuotes(value), 10);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Resolves an IdentityFile value the way ssh does (absolute, ~/, or relative to $HOME). */
function resolveIdentityFile(value: string): string | undefined {
  const raw = expandHome(stripQuotes(value));
  if (!raw || raw.includes("%")) return undefined;
  return isAbsolute(raw) ? raw : resolve(homedir(), raw);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
}

/** Expands Include patterns (with ~ and simple * / ? globs) into concrete files. */
function expandIncludePaths(pattern: string, baseDir: string): string[] {
  const target = expandHome(pattern);
  const absolute = isAbsolute(target) ? target : resolve(baseDir, target);
  if (!/[*?]/.test(absolute)) return existsSync(absolute) ? [absolute] : [];
  const directory = dirname(absolute);
  const matcher = globToRegExp(basename(absolute));
  try {
    return readdirSync(directory)
      .filter((name) => matcher.test(name))
      .sort()
      .map((name) => join(directory, name));
  } catch {
    return [];
  }
}

/** Reads a config file and inlines Include directives recursively, keeping line order. */
function readConfigLines(path: string, depth: number, seen: Set<string>): string[] {
  if (depth > MAX_INCLUDE_DEPTH || seen.has(path)) return [];
  seen.add(path);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseConfigLine(line);
    if (!parsed || parsed.keyword !== "include") {
      lines.push(line);
      continue;
    }
    for (const pattern of splitWords(parsed.value)) {
      for (const included of expandIncludePaths(pattern, dirname(path))) {
        lines.push(...readConfigLines(included, depth + 1, seen));
      }
    }
  }
  return lines;
}

/**
 * Parses ssh_config text into concrete host entries.
 *
 * Wildcard/negated patterns (`*`, `?`, `!`) are skipped because they cannot be
 * offered as a single connect target. Options are first-wins per alias, which
 * mirrors ssh's "first obtained value" rule for the keywords we support.
 */
export function parseSshConfigText(
  text: string,
  options: { defaultUser?: string; includeResolver?: (pattern: string, baseDir: string) => string[] } = {},
): SshConfigHost[] {
  const defaultUser = options.defaultUser ?? process.env.USER ?? process.env.LOGNAME ?? "root";
  const aliases = new Map<string, HostOptions>();
  let current: string[] | undefined;
  let currentOptions: HostOptions | undefined;

  const commit = () => {
    if (!current || !currentOptions) return;
    for (const alias of current) {
      const existing = aliases.get(alias);
      const merged: HostOptions = existing ?? {};
      if (merged.hostName === undefined && currentOptions.hostName !== undefined) merged.hostName = currentOptions.hostName;
      if (merged.user === undefined && currentOptions.user !== undefined) merged.user = currentOptions.user;
      if (merged.port === undefined && currentOptions.port !== undefined) merged.port = currentOptions.port;
      if (merged.identityFile === undefined && currentOptions.identityFile !== undefined) merged.identityFile = currentOptions.identityFile;
      aliases.set(alias, merged);
    }
  };

  for (const line of text.split(/\r?\n/)) {
    const parsed = parseConfigLine(line);
    if (!parsed) continue;
    const { keyword, value } = parsed;
    if (keyword === "include") {
      // Standalone includes are handled by readSshConfigHosts; text-parsing keeps
      // the include boundary by closing the current Host block.
      commit();
      current = undefined;
      currentOptions = undefined;
      continue;
    }
    if (keyword === "host") {
      commit();
      current = splitWords(value)
        .filter((pattern) => pattern.length > 0 && !/[*?!]/.test(pattern));
      currentOptions = {};
      continue;
    }
    if (keyword === "match") {
      commit();
      current = undefined;
      currentOptions = undefined;
      continue;
    }
    if (!current || !currentOptions) continue;
    if (keyword === "hostname" && currentOptions.hostName === undefined) {
      currentOptions.hostName = stripQuotes(value) || undefined;
    } else if (keyword === "user" && currentOptions.user === undefined) {
      currentOptions.user = stripQuotes(value) || undefined;
    } else if (keyword === "port" && currentOptions.port === undefined) {
      currentOptions.port = parsePort(value);
    } else if (keyword === "identityfile" && currentOptions.identityFile === undefined) {
      currentOptions.identityFile = resolveIdentityFile(value);
    }
  }
  commit();

  return [...aliases.entries()].map(([alias, options]) => ({
    alias,
    host: options.hostName ?? alias,
    port: options.port ?? DEFAULT_SSH_PORT,
    username: options.user ?? defaultUser,
    ...(options.identityFile ? { identityFile: options.identityFile } : {}),
  }));
}

/** Reads `~/.ssh/config` (following Include) and returns the usable host entries. */
export function readSshConfigHosts(
  configPath = join(homedir(), ".ssh", "config"),
  options: { defaultUser?: string } = {},
): SshConfigHost[] {
  if (!existsSync(configPath)) return [];
  const lines = readConfigLines(configPath, 0, new Set());
  return parseSshConfigText(lines.join("\n"), options);
}

/** Builds the `ssh ...` command string pi-web hands to the pi-ssh-remote extension. */
export function toSshCommand(host: SshConfigHost): string {
  const quoteArg = (value: string) => (/\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
  const parts = ["ssh"];
  if (host.identityFile) parts.push("-i", quoteArg(host.identityFile));
  parts.push(`${host.username}@${host.host}`);
  parts.push("-p", String(host.port));
  return parts.join(" ");
}
