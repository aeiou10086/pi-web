import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import type { EventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { allowsDefaultSshKeys } from "./ssh-default-identity-policy";
import { remoteFromEntries, remoteSessionState } from "./remote-session";
import { parseSshCommand, remoteAnchorDir, sameSshIdentity, type RemoteWorkspace } from "./remote-workspace";

// A server-only capability carried by this session's bus, not by event payloads,
// configuration or a global variable. The maintained SDK loader passes it only
// to the reviewed pi-ssh-remote factory, and never to the terminal CLI.
export const SSH_DEFAULT_KEYS = Symbol.for("pi-web:ssh-default-keys:v1");

export function bindSshWorkspaceAuth(bus: EventBus, manager: SessionManager, pin?: RemoteWorkspace): void {
  if (!pin || parseSshCommand(pin.command)?.identityFile) return;
  Object.defineProperty(bus, SSH_DEFAULT_KEYS, {
    value: (command: string): readonly string[] => {
      try {
        const target = parseSshCommand(command);
        if (!target || target.identityFile || !sameSshIdentity(command, pin.command)
          || normalize(manager.getCwd()) !== remoteAnchorDir(pin.workspaceKey)) return [];
        const branch = manager.getBranch();
        const stored = remoteFromEntries(branch);
        const state = remoteSessionState(branch)?.data as {
          version?: unknown; connected?: unknown; routeRemoteTools?: unknown; command?: unknown;
        } | undefined;
        if (!stored || stored.identityFile || stored.workspaceKey !== pin.workspaceKey || stored.cwd !== pin.cwd
          || !sameSshIdentity(stored.command, pin.command) || state?.version !== 1
          || state.connected !== true || state.routeRemoteTools !== true
          || !sameSshIdentity(state.command, pin.command)) return [];
        // This is the picker mismatch: a known config alias without IdentityFile
        // succeeds via OpenSSH's defaults, but ssh2 doesn't discover those keys.
        if (!allowsDefaultSshKeys(target)) return [];
        return ["id_ed25519", "id_ecdsa", "id_rsa"].map((name) => join(homedir(), ".ssh", name)).filter((file) => {
          const stat = lstatSync(file, { throwIfNoEntry: false });
          return stat?.isFile() && stat.size <= 1024 * 1024;
        });
      } catch {
        return []; // Invalid binding/config is never permission to try a key.
      }
    },
  });
}
