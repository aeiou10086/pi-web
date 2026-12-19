import { getFileApiUrl } from "../hooks/useFileWatch";
import { isRemoteIoPath } from "./remote-io-path";
import { resolveCwdRelativeLinkedFile } from "./file-links";

/** Probe only on click, with the same file access checks as the viewer. */
export async function resolveLinkedFilePath(filePath: string, cwd?: string, sessionId?: string | null): Promise<string> {
  const fallback = cwd && resolveCwdRelativeLinkedFile(filePath, cwd);
  if (!fallback) return filePath;
  // A same-origin URL in an SSH chat can only name a workspace file. Never
  // probe the web host first, even for a fresh composer without a session.
  if (cwd && isRemoteIoPath(cwd)) return fallback;

  const meta = (path: string) => fetch(getFileApiUrl(path, "meta", sessionId), { cache: "no-store" });
  try {
    const absolute = await meta(filePath);
    // Missing, outside the allowed roots, or not a regular file. Don't switch
    // files on transient server failures; let the viewer report the error.
    if ([400, 403, 404].includes(absolute.status) && (await meta(fallback)).ok) return fallback;
  } catch {
    // Keep the original path on network errors too.
  }
  return filePath;
}
