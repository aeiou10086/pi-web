import { stat } from "fs/promises";
import { resolve } from "path";
import { NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { createTerminal } from "@/lib/terminal-manager";
import { RemoteIoError, resolveRemoteFile } from "@/lib/remote-fs";
import { isRemoteAnchorDir } from "@/lib/remote-workspace";
import { hasParentDirectorySegment } from "@/lib/path-security";
import { resolvesToRemoteStorage } from "@/lib/remote-storage";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  try {
    const body = await req.json() as { id?: unknown; cwd?: unknown; cols?: unknown; rows?: unknown; sessionId?: unknown };
    if (body.id !== undefined && (typeof body.id !== "string" || !/^[a-f0-9]{32}$/.test(body.id))) {
      return NextResponse.json({ error: "Invalid terminal id" }, { status: 400 });
    }
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd required" }, { status: 400 });
    }
    const cwd = resolve(body.cwd);
    if (hasParentDirectorySegment(body.cwd)) throw new RemoteIoError();
    if (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !body.sessionId.trim())) {
      return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
    }
    const remote = await resolveRemoteFile(body.cwd, body.sessionId);
    const cols = typeof body.cols === "number" ? body.cols : 80;
    const rows = typeof body.rows === "number" ? body.rows : 24;
    const terminalId = body.id as string | undefined;
    if (remote) {
      // Only the validated workspace itself, not an arbitrary virtual child.
      if (!isRemoteAnchorDir(cwd)) throw new RemoteIoError();
      const id = createTerminal(cwd, cols, rows, terminalId, { ...remote.target, remotePath: remote.remotePath });
      return NextResponse.json({ id, remote: true });
    }
    if ("remote" in body || "remoteWorkspace" in body) throw new RemoteIoError();
    let cwdStat;
    try {
      cwdStat = await stat(cwd);
    } catch (error) {
      // A project folder deleted or moved outside pi-web: the typed refusal the
      // other routes give, not a 500 with the OS error text (#1422).
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return NextResponse.json(cwdMissingBody(cwd), { status: 400 });
      throw error;
    }
    if (!cwdStat.isDirectory()) {
      return NextResponse.json({ error: "cwd must be a directory" }, { status: 400 });
    }
    const roots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, roots) || resolvesToRemoteStorage(cwd)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const id = createTerminal(cwd, cols, rows, terminalId);
    return NextResponse.json({ id });
  } catch (error) {
    if (error instanceof RemoteIoError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
