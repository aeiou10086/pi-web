import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readRegularFileText } from "./regular-file";
import { parseSshConfigText } from "./ssh-config";
import type { ResolvedSshTarget } from "./remote-workspace";

/** The picker reader is intentionally lossy. Authentication must also inspect
 * raw directives: unresolved IdentityFile tokens are explicit identities too.
 * Exact Include files are expanded; Match or dynamic/glob Include paths opt out.
 * Users can still choose an explicit -i without this compatibility fallback. */
function expandedConfig(file: string, base: string, seen = new Set<string>()): string {
  if (seen.size >= 8 || seen.has(file)) throw new Error("Unresolved SSH Include");
  seen.add(file);
  const text = readRegularFileText(file, 1024 * 1024);
  if (text === undefined) throw new Error("Missing SSH config");
  return text.split(/\r?\n/).map(line => {
    const include = /^\s*include\s*(?:=\s*)?(.*)$/i.exec(line);
    if (!include) return line;
    const words = include[1].match(/"[^"\\]*"|'[^']*'|\S+/g) ?? [];
    if (!words.length) throw new Error("Empty SSH Include");
    return words.map(word => {
      const name = word.replace(/^['"]|['"]$/g, "");
      if (!name || /[*?%$\\#]/.test(name) || (name.startsWith("~") && !name.startsWith("~/"))) {
        throw new Error("Unresolved SSH Include");
      }
      const next = name.startsWith("~/") ? join(homedir(), name.slice(2)) : isAbsolute(name) ? name : resolve(base, name);
      return expandedConfig(next, base, seen);
    }).join("\n");
  }).join("\n");
}

export function allowsDefaultSshKeys(target: ResolvedSshTarget, configPath = join(homedir(), ".ssh", "config")): boolean {
  try {
    const text = expandedConfig(configPath, dirname(configPath));
    if (text.length > 1024 * 1024) return false;
    const hosts = parseSshConfigText(text).filter((host) => host.host.toLowerCase() === target.host.toLowerCase()
      && host.username === target.username && host.port === target.port);
    if (!hosts.length) return false;
    const names = [target.host, ...hosts.map((host) => host.alias)].map(name => name.toLowerCase());
    let applies = true;
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*)?(.*)$/.exec(line);
      if (!match) continue;
      const keyword = match[1].toLowerCase();
      if (keyword === "include" || keyword === "match") return false;
      if (keyword === "host") {
        const patterns = match[2].trim().split(/\s+/).map(word => word.replace(/^['"]|['"]$/g, "").toLowerCase());
        if (!patterns.length || patterns.some(p => /[,\\#]/.test(p))) return false;
        const matches = (pattern: string, name: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(name);
        applies = names.some(name => patterns.some(p => !p.startsWith("!") && matches(p, name))
          && !patterns.some(p => p.startsWith("!") && matches(p.slice(1), name)));
      } else if (applies && ["identityfile", "identityagent", "identitiesonly", "certificatefile", "pubkeyauthentication",
        "preferredauthentications", "pkcs11provider", "securitykeyprovider"].includes(keyword)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
