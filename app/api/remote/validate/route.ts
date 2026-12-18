import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { remoteAnchorDir, validateRemoteCwd, writeRemoteWorkspaceSidecar } from "@/lib/remote-workspace";
import { pickerWorkspace } from "../picker-workspace";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const remote = await pickerWorkspace(request, "cwd");
    const validation = await validateRemoteCwd(remote, remote.cwd);
    if (!validation.ok) return NextResponse.json({ error: validation.error }, { status: 400 });
    // The local anchor is an identifier, not a local files grant.
    writeRemoteWorkspaceSidecar(remote);
    return NextResponse.json({ success: true, remote: { ...remote, anchorDir: remoteAnchorDir(remote.workspaceKey) } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 400 });
  }
}
