/** UI hint only. Authorization is always server-side (remote-fs). A stale
 * anchor from a different agent directory must not become a local workspace. */
export function isRemoteIoPath(value: string): boolean {
  const path = value.replace(/\\/g, "/");
  return /^(?:\/?remote:ssh:|\/?[^/]+@[^/]+:\/)/i.test(path)
    || /(?:^|\/)remote-workspaces\/[0-9a-f]{16}(?:\/|$)/i.test(path);
}

/** In particular, never open an absolute chat link on the web server simply
 * because the remote machine has a file with the same absolute name. */
export function isAnchoredFile(filePath: string, cwd: string): boolean {
  const path = filePath.replace(/\\/g, "/");
  const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return /\/remote-workspaces\/[0-9a-f]{16}$/i.test(root)
    && path.startsWith(`${root}/`) && !path.split("/").includes("..");
}

/** `sandbox:/mnt/data/...` artifacts live outside the remote anchor but belong
 * to that remote session; the server still verifies the SSH binding and path. */
export function isRemoteArtifactFile(filePath: string, cwd?: string): boolean {
  const path = filePath.replace(/\\/g, "/");
  return Boolean(cwd && isRemoteIoPath(cwd) && /^\/mnt\/data(?:\/|$)/.test(path) && !path.split("/").includes(".."));
}
