import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { runInThisContext } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";
import { NextRequest } from "next/server.js";

const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-remote-io-")));
const agent = join(base, "agent");
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agent;
test.after(() => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const workspace = await jiti.import("./remote-workspace.ts");
const { splitShellWords } = await jiti.import("./shell-words.ts");
const { TEXT_PREVIEW_MAX_BYTES } = await jiti.import("./file-types.ts");
const { isAnchoredFile, isRemoteIoPath } = await jiti.import("./remote-io-path.ts");
const { encodeFilePathForApi } = await jiti.import("./file-paths.ts");

// Like the terminal-manager tests, load the production handlers with the two
// process boundaries replaced. Neither real ssh nor node-pty is ever loaded.
function load(file, overrides) {
  const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } });
  const exports = {};
  runInThisContext(`(function(exports, require) {${outputText}\n})`, { filename: file })(exports, (name) => {
    if (Object.hasOwn(overrides, name)) return overrides[name];
    assert.notEqual(name, "node-pty");
    return jiti(name);
  });
  return exports;
}

const cwd = join(base, "remote's space");
const remote = await workspace.buildRemoteWorkspaceFromCommand("ssh dev@machine.invalid -p 2222", cwd);
const anchor = workspace.remoteAnchorDir(remote.workspaceKey);
const sessions = [];
const calls = [];
const spawns = [];
let failure;
let failSpawn = false;
async function transport(target, command) {
  calls.push({ target, command });
  if (failure) return failure;
  const parsed = splitShellWords(command);
  assert.equal(parsed.ok, true);
  const [python, ...args] = parsed.words.map(({ text }) => text);
  assert.equal(python, "python3");
  assert.deepEqual(args.slice(0, 3), ["-I", "-S", "-c"]);
  assert.ok(args[5] === cwd || args[5].startsWith(`${cwd}/`));
  // Exercise the exact remote reader on synthetic data, never a shell.
  const result = spawnSync("python3", args, { encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}
const io = load("./remote-fs.ts", {
  "./remote-workspace": { ...workspace, runRemoteCommand: transport },
  "./session-reader": { listAllSessions: async () => sessions },
});
const manager = load("./terminal-manager.ts", {
  "@earendil-works/pi-coding-agent": {},
  "node-pty": { spawn(file, args, options) {
    spawns.push({ file, args, options });
    if (failSpawn) throw new Error("synthetic launch error");
    return { onData() {}, onExit() {}, resize() {}, write() {}, kill() {} };
  } },
});
const overrides = {
  "@/lib/remote-fs": io,
  "@/lib/terminal-manager": manager,
  "@/lib/file-access": {
    ...await jiti.import("./file-access.ts"),
    // Deliberately grant the local parent, so a fallback would succeed.
    getAllowedFileRoots: async () => new Set([base]),
  },
};
const files = load("../app/api/files/[...path]/route.ts", overrides);
const terminals = load("../app/api/terminal/route.ts", overrides);
const terminal = load("../app/api/terminal/[id]/route.ts", overrides);

function file(path, type, body) {
  const url = encodeFilePathForApi(path);
  const request = new NextRequest(`http://localhost/api/files/${url}?type=${type}`, body && {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return files[body ? "POST" : "GET"](request, { params: Promise.resolve({ path: url.split("/").map(decodeURIComponent) }) });
}
function start(cwd, id = "a".repeat(32), extra = {}) {
  return terminals.POST(new Request("http://localhost/api/terminal", {
    method: "POST", body: JSON.stringify({ cwd, id, cols: 105, rows: 31, ...extra }),
  }));
}

fs.mkdirSync(join(cwd, "src"), { recursive: true });
fs.mkdirSync(join(cwd, "node_modules"));
fs.mkdirSync(join(cwd, ".git"));
fs.writeFileSync(join(cwd, "a.txt"), "remote");
fs.writeFileSync(join(cwd, "src", "a'\t中.ts"), "hello");
fs.writeFileSync(join(base, "local.txt"), "local");
fs.symlinkSync(base, join(cwd, "outside"), "dir");
fs.symlinkSync(join(base, "local.txt"), join(cwd, "link"));
workspace.writeRemoteWorkspaceSidecar(remote);
fs.writeFileSync(join(anchor, "a.txt"), "LOCAL DECOY");
fs.symlinkSync(anchor, join(base, "alias"), "dir");

test("a verified sidecar routes list/meta/read to SSH without granting local access", async () => {
  const listing = await file(anchor, "list");
  assert.equal(listing.status, 200, await listing.clone().text());
  assert.deepEqual((await listing.json()).entries.map((e) => e.name), ["src", "a.txt"]);
  const shown = await (await file(anchor, "list&hidden=1")).json();
  assert.equal(shown.entries.find((e) => e.name === "node_modules").hidden, "excluded");
  assert.ok(!shown.entries.some((e) => e.name === ".git"));
  assert.deepEqual(calls.at(-1).target, { host: "machine.invalid", username: "dev", port: 2222 });
  const meta = await (await file(join(anchor, "src", "a'\t中.ts"), "meta")).json();
  assert.equal(meta.size, 5);
  assert.equal(meta.language, "typescript");
  const data = await (await file(join(anchor, "a.txt"), "read")).json();
  assert.equal(data.content, "remote");
  assert.equal(data.edit, undefined);
  assert.equal((await file(join(anchor, "remote-workspace.json"), "read")).status, 404);
  assert.equal((await file(join(anchor, "outside", "local.txt"), "read")).status, 403);
  assert.equal((await file(join(anchor, "link"), "read")).status, 403);
});

test("text is bounded on byte offsets, including UTF-8 and UTF-16 boundaries", async () => {
  const path = join(anchor, "big.txt");
  for (const [input, bytes] of [
    ["x".repeat(TEXT_PREVIEW_MAX_BYTES - 1) + "😀!", "utf8"],
    ["\ufeff" + "x".repeat(TEXT_PREVIEW_MAX_BYTES / 2 - 2) + "😀!", "utf16le"],
  ]) {
    fs.writeFileSync(join(cwd, "big.txt"), input, bytes);
    const first = await (await file(path, "read")).json();
    assert.equal(first.truncated, true);
    assert.ok(first.nextOffset <= TEXT_PREVIEW_MAX_BYTES);
    const last = await (await file(path, `read&offset=${first.nextOffset}`)).json();
    assert.equal(first.content + last.content, input.replace(/^\ufeff/, ""));
    assert.equal(last.truncated, false);
  }
  for (const raw of ["-1", "1.2", "99999999", "1e9"]) assert.equal((await file(path, `read&offset=${raw}`)).status, 400);
  fs.writeFileSync(join(cwd, "big.txt"), "\0");
  assert.equal((await file(path, "read")).status, 501);
});

test("unsupported operations never use anchor contents, including move and upload destinations", async () => {
  const count = calls.length;
  for (const type of ["watch", "download", "preview"]) assert.equal((await file(join(anchor, "a.txt"), type)).status, 501);
  assert.equal((await file(join(base, "local.txt"), "read&remote=1")).status, 403);
  assert.equal((await file(base, "list&remote=1")).status, 403);
  assert.equal((await file(join(anchor, "a.png"), "read")).status, 501);
  for (const type of ["allow-link", "mkdir", "move", "delete", "write", "upload", "upload-check"]) {
    assert.equal((await file(anchor, type, {})).status, 403, type);
  }
  assert.equal((await file(join(base, "local.txt"), "move", { name: "b.txt", destination: anchor })).status, 403);
  assert.equal((await file(base, "upload-check", { paths: [relative(base, join(anchor, "a.txt"))] })).status, 403);
  assert.equal((await file(join(base, "alias", "a.txt"), "read")).status, 403);
  assert.equal((await file(join(base, "alias"), "mkdir", { name: "b" })).status, 403);
  assert.equal(calls.length, count);
  assert.equal(fs.readFileSync(join(anchor, "a.txt"), "utf8"), "LOCAL DECOY");
});

test("invalid, stale, missing and mismatched descriptors fail closed, even under a local root", async () => {
  const before = [calls.length, spawns.length];
  const broken = join(agent, "remote-workspaces", "b".repeat(16));
  fs.mkdirSync(broken);
  fs.writeFileSync(join(broken, "a.txt"), "LOCAL DECOY");
  for (const data of [undefined, "not-json", JSON.stringify(remote)]) {
    if (data) fs.writeFileSync(join(broken, "remote-workspace.json"), data);
    assert.equal((await file(join(broken, "a.txt"), "read")).status, 403);
    assert.equal((await start(broken)).status, 403);
  }
  for (const command of ["invalid", "ssh dev@different.invalid -p 2222"]) {
    workspace.writeRemoteWorkspaceSidecar({ ...remote, command });
    try {
      assert.equal((await file(join(anchor, "a.txt"), "read")).status, 403);
      assert.equal((await start(anchor)).status, 403);
    } finally { workspace.writeRemoteWorkspaceSidecar(remote); }
  }
  for (const path of [remote.workspaceKey, remote.label, join(base, "alias"), `${anchor}/../..`, join(anchor, "src")]) {
    assert.equal((await start(path)).status, 403);
  }
  assert.equal((await start(base, undefined, { remote: true })).status, 403);
  assert.deepEqual([calls.length, spawns.length], before);
});

test("legacy remote sessions work without sidecars; local links from them are refused", async (t) => {
  sessions.push({ id: "remote", cwd: anchor, remoteWorkspace: remote });
  fs.unlinkSync(join(anchor, "remote-workspace.json"));
  t.after(() => { sessions.length = 0; workspace.writeRemoteWorkspaceSidecar(remote); });
  assert.equal((await file(join(base, "local.txt"), "read&sessionId=remote")).status, 403);
  assert.equal((await (await file(join(anchor, "a.txt"), "read&sessionId=remote")).json()).content, "remote");
  assert.equal((await (await file(join(base, "local.txt"), "read")).json()).content, "local");
});

test("failed or malformed SSH responses never retry against the local file", async (t) => {
  t.after(() => { failure = undefined; });
  for (failure of [{ code: 255 }, { code: null }, { code: 0, stdout: "bad" },
    { code: 0, stdout: JSON.stringify({ isFile: true, isDirectory: false, size: 1, header: "", bytes: "" }) }]) {
    const response = await file(join(anchor, "a.txt"), "read");
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /LOCAL DECOY/);
  }
});

test("two terminal tabs spawn separate SSH PTYs; reconnect verifies the original target; failure launches nothing else", async (t) => {
  const first = "1".repeat(32), second = "2".repeat(32);
  t.after(() => { failSpawn = false; manager.killTerminal(first, true); manager.killTerminal(second, true); });
  const before = spawns.length;
  for (const id of [first, second, first]) {
    assert.deepEqual(await (await start(anchor, id)).json(), { id, remote: true });
  }
  assert.equal(spawns.length, before + 2);
  for (const { file, args, options } of spawns.slice(before)) {
    assert.equal(file, "ssh");
    assert.deepEqual(args.slice(-4, -1), ["-p", "2222", "dev@machine.invalid"]);
    assert.equal(args.at(-1), `cd ${workspace.quotePosixShellArg(cwd)} && exec "\${SHELL:-/bin/sh}" -l`);
    assert.notEqual(options.cwd, anchor);
    assert.equal(options.cols, 105);
    assert.equal(options.rows, 31);
  }
  const restored = await terminal.GET(null, { params: Promise.resolve({ id: first }) });
  assert.deepEqual(await restored.json(), { id: first, cwd: anchor, remote: true });
  assert.throws(() => manager.createTerminal(anchor, 80, 24, first), /Remote workspace/);
  assert.throws(() => manager.createTerminal(base, 80, 24, first), /different workspace/);
  assert.throws(() => manager.createTerminal(anchor, 80, 24, first, { ...remote, remotePath: "/other" }), /different workspace/);
  failSpawn = true;
  assert.equal((await start(anchor)).status, 500);
  assert.deepEqual(spawns.slice(before).map((s) => s.file), ["ssh", "ssh", "ssh"]);
});

test("local terminals still require a local grant and keep the old response shape", async (t) => {
  const id = "3".repeat(32);
  t.after(() => manager.killTerminal(id, true));
  const before = spawns.length;
  assert.equal((await start(tmpdir(), id)).status, 403);
  assert.deepEqual(await (await start(base, id)).json(), { id });
  assert.equal(spawns.length, before + 1);
  assert.notEqual(spawns.at(-1).file, "ssh");
  assert.equal(spawns.at(-1).options.cwd, base);
  assert.equal((await start(anchor, id)).ok, false);
  assert.equal(spawns.length, before + 1);
});

test("viewer rejects absolute local and cross-workspace paths before fetching", () => {
  assert.equal(isRemoteIoPath(anchor), true);
  assert.equal(isRemoteIoPath(remote.workspaceKey), true);
  assert.equal(isRemoteIoPath(remote.label), true);
  assert.equal(isAnchoredFile(join(anchor, "a.txt"), anchor), true);
  assert.equal(isAnchoredFile(join(base, "local.txt"), anchor), false);
  assert.equal(isAnchoredFile(`${anchor}/../a.txt`, anchor), false);
  assert.equal(isAnchoredFile(`${anchor}0/a.txt`, anchor), false);
});


test("a changed SSH identity for the same anchor cannot redirect a session file request", async (t) => {
  sessions.push({ id: "bound", cwd: anchor, remoteWorkspace: remote });
  t.after(() => { sessions.length = 0; workspace.writeRemoteWorkspaceSidecar(remote); });
  const original = calls.length;
  workspace.writeRemoteWorkspaceSidecar({ ...remote, command: "ssh -i /fixture/other -p 2222 dev@machine.invalid" });
  for (const id of ["bound", "absent"]) {
    assert.equal((await file(join(anchor, "a.txt"), `read&sessionId=${id}`)).status, 403);
  }
  assert.equal(calls.length, original);
});
