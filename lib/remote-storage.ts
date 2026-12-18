import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { isPathWithinRoots } from "./path-security";
import { resolveExistingPath } from "./paths";
import { isRemoteIoPath } from "./remote-io-path";

export function remoteStorageRoot(): string {
  return resolve(getAgentDir(), "remote-workspaces");
}

/** Reserve the entire namespace, including missing/broken anchors. A local
 * allow-list grant for an enclosing folder never makes a sidecar editable. */
export function isRemoteStoragePath(path: string): boolean {
  return isRemoteIoPath(path) || isPathWithinRoots(path, new Set([remoteStorageRoot()]));
}

/** Also refuse local links to the backing store. Call after local authorization. */
export function resolvesToRemoteStorage(path: string): boolean {
  const real = resolveExistingPath(path);
  return isRemoteStoragePath(real) || isPathWithinRoots(real, new Set([resolveExistingPath(remoteStorageRoot())]));
}
