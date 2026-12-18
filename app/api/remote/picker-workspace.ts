import { buildRemoteWorkspace, buildRemoteWorkspaceFromCommand, parseSshCommand } from "@/lib/remote-workspace";
import { checkedRemote } from "@/lib/remote-session";
import { refusal } from "@/lib/errors";

// Browse and validation must resolve the exact same destination (including ~).
export async function pickerWorkspace(request: Request, field: "path" | "cwd") {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw refusal("Expected an SSH destination", 400);
  function text(key: string) {
    if (body[key] === undefined) return undefined;
    if (typeof body[key] !== "string" || /[\r\n\0]/.test(body[key])) throw refusal(`Invalid ${key}`, 400);
    return body[key].trim() || undefined;
  }
  const cwd = text(field) ?? (field === "path" ? "/" : undefined);
  if (!cwd || !/^(\/|~(?:\/|$))/.test(cwd)) throw refusal("Expected an absolute SSH directory or ~", 400);
  const command = text("command");
  const host = text("host");
  const alias = text("alias");
  const username = text("username");
  const identityFile = text("identityFile");
  const port = body.port;
  if ([host, alias, command].filter(Boolean).length !== 1 || (body.command !== undefined && !command)
    || (command && !parseSshCommand(command)) || (alias && /^-|[\s/@]/.test(alias))
    || (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) {
    throw refusal("Invalid SSH destination", 400);
  }
  const remote = command
    ? await buildRemoteWorkspaceFromCommand(command, cwd)
    : await buildRemoteWorkspace({ alias, host, username, identityFile, port, cwd });
  return checkedRemote(remote);
}
