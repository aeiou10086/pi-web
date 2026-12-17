import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NextResponse } from "next/server";
import { writePrivateFileAtomicSync } from "@/lib/atomic-file";
import { readSshConfigHosts, toSshCommand } from "@/lib/ssh-config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface EndpointConfig {
  sshCommand?: string;
  remoteCwd?: string;
  note?: string;
  [key: string]: unknown;
}

interface RemoteConfigFile {
  activeEndpoint?: string;
  endpoints?: Record<string, EndpointConfig>;
  [key: string]: unknown;
}

interface EndpointEntry {
  key: string;
  sshCommand?: string;
  remoteCwd?: string;
  note?: string;
  /** Primary source: live `~/.ssh/config` host, or an endpoint only the pi-ssh-remote extension remembers. */
  source: "ssh-config" | "saved";
  /** ssh_config Host alias. */
  alias?: string;
  /** True when the pi-ssh-remote extension also has a saved record for this key, so it can be forgotten here. */
  deletable?: boolean;
}

function endpointFilePath(): string {
  return join(getAgentDir(), "ssh-remote-config.json");
}

async function readRemoteConfig(): Promise<RemoteConfigFile> {
  try {
    return JSON.parse(await readFile(endpointFilePath(), "utf8")) as RemoteConfigFile;
  } catch {
    return {};
  }
}

/**
 * Lists remote targets for the directory picker.
 *
 * `~/.ssh/config` is the primary source (re-read on every request, so editing it
 * takes effect immediately); records saved by the pi-ssh-remote extension are
 * merged onto the matching host and kept as a "history" tail for hosts that are
 * no longer declared in the config, so they can be forgotten from the UI.
 */
export async function GET() {
  try {
    const config = await readRemoteConfig();
    const savedEntries = Object.entries(config.endpoints ?? {}).map(([key, endpoint]) => ({
      key,
      sshCommand: endpoint.sshCommand,
      remoteCwd: endpoint.remoteCwd,
      note: endpoint.note,
    }));
    const savedByKey = new Map(savedEntries.map((endpoint) => [endpoint.key, endpoint]));

    let fromSshConfig: EndpointEntry[] = [];
    try {
      fromSshConfig = readSshConfigHosts()
        .map((host) => {
          const key = `${host.username}@${host.host}:${host.port}`;
          const saved = savedByKey.get(key);
          savedByKey.delete(key);
          return {
            key,
            // Prefer the command the extension actually connected with when there is one.
            sshCommand: saved?.sshCommand ?? toSshCommand(host),
            ...(saved?.remoteCwd ? { remoteCwd: saved.remoteCwd } : {}),
            ...(saved?.note ? { note: saved.note } : {}),
            source: "ssh-config" as const,
            alias: host.alias,
            ...(saved ? { deletable: true } : {}),
          };
        })
        .sort((left, right) => (left.alias ?? left.key).localeCompare(right.alias ?? right.key));
    } catch {
      fromSshConfig = [];
    }

    const history: EndpointEntry[] = [...savedByKey.values()].map((endpoint) => ({
      key: endpoint.key,
      sshCommand: endpoint.sshCommand,
      ...(endpoint.remoteCwd ? { remoteCwd: endpoint.remoteCwd } : {}),
      ...(endpoint.note ? { note: endpoint.note } : {}),
      source: "saved" as const,
      deletable: true,
    }));

    return NextResponse.json({
      activeEndpoint: config.activeEndpoint,
      endpoints: [...fromSshConfig, ...history],
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

/**
 * DELETE /api/remote/endpoints?key=user@host:port — forgets a saved endpoint
 * (note, remembered remote cwd, explicit identity). Hosts declared in
 * `~/.ssh/config` stay listed; only the saved record is dropped.
 */
export async function DELETE(req: Request) {
  try {
    const key = new URL(req.url).searchParams.get("key")?.trim();
    if (!key) return NextResponse.json({ error: "缺少 key 参数" }, { status: 400 });

    const config = await readRemoteConfig();
    const endpoints = { ...(config.endpoints ?? {}) };
    if (!(key in endpoints)) {
      return NextResponse.json({ success: true, removed: false });
    }
    delete endpoints[key];

    const next: RemoteConfigFile = { ...config, endpoints };
    if (next.activeEndpoint === key) delete next.activeEndpoint;

    writePrivateFileAtomicSync(endpointFilePath(), `${JSON.stringify(next, null, 2)}\n`);
    return NextResponse.json({ success: true, removed: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
