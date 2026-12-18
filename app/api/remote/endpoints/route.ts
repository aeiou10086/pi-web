import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NextResponse } from "next/server";
import { writePrivateFileAtomicSync } from "@/lib/atomic-file";
import { readSshConfigHosts, toSshCommand } from "@/lib/ssh-config";
import { parseSshCommand } from "@/lib/remote-workspace";
import { errorMessage } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SavedEndpoint = { sshCommand?: string; remoteCwd?: string; note?: string };
type History = { activeEndpoint?: string; endpoints?: Record<string, SavedEndpoint> };

function historyPath() {
  return join(getAgentDir(), "ssh-remote-config.json");
}

function history(): History {
  try {
    const config = JSON.parse(readFileSync(historyPath(), "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)
      || (config.endpoints !== undefined && (!config.endpoints || typeof config.endpoints !== "object" || Array.isArray(config.endpoints)))) {
      throw new Error("Invalid SSH history");
    }
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

// Don't return arbitrary extension data. A stale saved command may not point at
// the same destination any more, so never silently retarget a config row.
function savedFields(key: string, saved?: SavedEndpoint) {
  const target = typeof saved?.sshCommand === "string" ? parseSshCommand(saved.sshCommand) : undefined;
  return {
    sshCommand: target && `${target.username}@${target.host}:${target.port}` === key ? saved?.sshCommand : undefined,
    remoteCwd: typeof saved?.remoteCwd === "string" ? saved.remoteCwd : undefined,
    note: typeof saved?.note === "string" ? saved.note : undefined,
  };
}

export async function GET() {
  try {
    const config = history();
    const saved = new Map(Object.entries(config.endpoints ?? {}));
    const hosts = readSshConfigHosts().sort((a, b) => a.alias.localeCompare(b.alias)).map((host) => {
      const key = `${host.username}@${host.host}:${host.port}`;
      const fields = savedFields(key, saved.get(key));
      const deletable = saved.delete(key);
      return { ...fields, key, source: "ssh-config", alias: host.alias, deletable, sshCommand: fields.sshCommand ?? toSshCommand(host) };
    });
    const tail = [...saved].map(([key, entry]) => ({ key, ...savedFields(key, entry), source: "saved", deletable: true }));
    return NextResponse.json({ activeEndpoint: config.activeEndpoint, endpoints: [...hosts, ...tail] });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

// Forget only an extension history entry. No await between read and atomic rewrite.
export async function DELETE(request: Request) {
  try {
    const key = new URL(request.url).searchParams.get("key")?.trim();
    if (!key) return NextResponse.json({ error: "Missing endpoint key" }, { status: 400 });
    const config = history();
    if (!config.endpoints || !Object.hasOwn(config.endpoints, key)) {
      return NextResponse.json({ success: true, removed: false });
    }
    delete config.endpoints[key];
    if (config.activeEndpoint === key) delete config.activeEndpoint;
    writePrivateFileAtomicSync(historyPath(), `${JSON.stringify(config, null, 2)}\n`);
    return NextResponse.json({ success: true, removed: true });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
