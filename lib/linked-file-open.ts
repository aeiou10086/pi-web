import { encodeFilePathForApi } from "./file-paths";
import { isPathInside, resolveCwdRelativeLinkedFile } from "./file-links";

async function linkedFileExists(filePath: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/files/${encodeFilePathForApi(filePath)}?type=meta`, {
      method: "GET",
      cache: "no-store",
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Resolve a linked file to the path that actually exists on disk.
 *
 * Markdown links resolve to an absolute path first. When that reading sits
 * outside the session cwd, the model may have prefixed a cwd-relative path with
 * the app origin (e.g. `http://127.0.0.1:30142/tmp/report.md` meaning
 * `<cwd>/tmp/report.md`). Prefer the absolute reading when it exists; otherwise
 * fall back to the cwd-relative reading. Returns the absolute path as-is when
 * neither candidate exists so the viewer can report a clear not-found.
 */
export async function resolveLinkedFilePath(filePath: string, cwd?: string): Promise<string> {
  if (!cwd || filePath === cwd || isPathInside(filePath, cwd)) return filePath;

  const fallback = resolveCwdRelativeLinkedFile(filePath, cwd);
  if (!fallback) return filePath;

  if (await linkedFileExists(filePath)) return filePath;
  if (await linkedFileExists(fallback)) return fallback;
  return filePath;
}
