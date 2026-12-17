import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getPackageDir, VERSION, type InlineExtension } from "@earendil-works/pi-coding-agent";

// The two blue/green worktrees are interchangeable. The SDK embeds the physical
// package path near the start of every provider prompt. Keep only the reference
// material stable; PI_PACKAGE_DIR would also redirect themes and other resources.
const resources = ["README.md", "docs", "examples"];

function fingerprint(root: string, copyTo?: string): string {
  const hash = createHash("sha256");
  function visit(path: string) {
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      if (copyTo) mkdirSync(join(copyTo, path), { mode: 0o700 });
      for (const entry of readdirSync(full).sort()) visit(join(path, entry));
    } else {
      if (!stat.isFile()) throw new Error("Unexpected SDK documentation entry");
      const bytes = readFileSync(full);
      hash.update(JSON.stringify([path, bytes.length])).update(bytes);
      if (copyTo) writeFileSync(join(copyTo, path), bytes, { flag: "wx", mode: 0o400 });
    }
  }
  for (const name of resources) visit(name);
  return hash.digest("hex");
}

export function snapshotPiDocs(source: string, store: string): string {
  const digest = fingerprint(source);
  const target = join(store, `${VERSION}-${digest.slice(0, 16)}`);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const dir = lstatSync(store);
  if (!dir.isDirectory() || (dir.mode & 0o022) !== 0 || (process.getuid && dir.uid !== process.getuid())) {
    throw new Error("Invalid SDK documentation store");
  }
  if (!existsSync(target)) {
    const temp = mkdtempSync(join(store, ".preparing-"));
    try {
      if (fingerprint(source, temp) !== digest) throw new Error("SDK documentation changed during copy");
      try {
        renameSync(temp, target);
      } catch (error) {
        if (!existsSync(target)) throw error; // A concurrent server may have won.
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (!lstatSync(target).isDirectory() || fingerprint(target) !== digest) {
    throw new Error("SDK documentation snapshot mismatch");
  }
  return target;
}

export function stableDocsExtension(source: string, snapshot: string): InlineExtension {
  return {
    name: "pi-web-stable-docs",
    hidden: true,
    factory(pi) {
      pi.on("before_agent_start", (event) => {
        const options = event.systemPromptOptions;
        if (options.customPrompt || options.forceSystemPrompt !== undefined || Object.hasOwn(options.sections, "docs")) return;
        // Override the SDK's built-in section, not a custom prompt or the
        // complete message. Keep the SDK's wording, ordering and transcript deltas.
        const docs = /(?:^|\n)<docs>\n([\s\S]*?)\n<\/docs>(?:\n|$)/.exec(event.systemPrompt)?.[1];
        if (!docs || !resources.every((name) => docs.includes(join(source, name)))) return;
        options.sections.docs = docs.replaceAll(source, () => snapshot);
      });
    },
  };
}

let cached: InlineExtension[] | undefined;
export function blueGreenDocs(): InlineExtension[] {
  if (!["prod", "staging"].includes(process.env.PIWEB_ROLE ?? "")) return [];
  if (cached) return cached;
  try {
    const source = getPackageDir();
    const snapshot = snapshotPiDocs(source, join(homedir(), ".piweb", "sdk-docs"));
    cached = [stableDocsExtension(source, snapshot)];
  } catch {
    // Never prevent a session from starting or use unverified docs.
    console.warn("[pi-web] SDK documentation snapshot unavailable; using SDK paths");
    cached = [];
  }
  return cached;
}
