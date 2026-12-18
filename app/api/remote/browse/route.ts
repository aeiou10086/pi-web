import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { remoteListDir } from "@/lib/remote-fs";
import { pickerWorkspace } from "../picker-workspace";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const remote = await pickerWorkspace(request, "path");
    const path = remote.cwd;
    const directories = (await remoteListDir(remote, path, request.signal))
      .filter((entry) => entry.isDir)
      .map((entry) => ({ name: entry.name, path: `${path === "/" ? "" : path}/${entry.name}` }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const parentPath = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
    return NextResponse.json({ path, parentPath, directories });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 400 });
  }
}
