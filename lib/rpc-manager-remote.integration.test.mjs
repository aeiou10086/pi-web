import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

// Exercise the real SDK registry, session file and reload, never a live provider or
// an SSH process. A fake extension answers status and tools; stub executeBash
// even for refusals so a regression cannot send a command to either machine.
process.env.PI_OFFLINE = "1";
const root = await mkdtemp(join(tmpdir(), "pi-web-remote-rpc-"));
test.after(() => rm(root, { recursive: true, force: true }));
const agent = process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const ext = join(agent, "extensions", "pi-ssh-remote.ts");
await mkdir(join(agent, "extensions"), { recursive: true });
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, fsCache: false });
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { getRpcSessionInfos, setRpcSessionTools, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { newSessionWorkspace } = await jiti.import("./remote-session.ts");
const {
  REMOTE_WORKSPACE_ENTRY_TYPE: workspace, REMOTE_SESSION_STATE_ENTRY_TYPE: state,
  remoteAnchorDir, writeRemoteWorkspaceSidecar,
} = await jiti.import("./remote-workspace.ts");
const remote = {
  workspaceKey: "remote:ssh:machine.invalid:2222:dev:/work", cwd: "/work", label: "fixture",
  host: "machine.invalid", port: 2222, username: "dev", command: "ssh dev@machine.invalid -p 2222",
};
const anchor = remoteAnchorDir(remote.workspaceKey);
const sidecar = join(anchor, "remote-workspace.json");
const connected = { version: 1, connected: true, command: remote.command, cwd: remote.cwd, routeRemoteTools: true };
const routed = ["bash", "edit", "read", "write"];
const names = (session) => session.inner.getActiveToolNames().sort();
const entries = (session, type) => session.inner.sessionManager.getEntries().filter((e) => e.customType === type);
const read = (session) => session.inner.agent.state.tools.find((t) => t.name === "read").execute("read-id", { path: "probe" });
const bang = (session) => session.send({ type: "bash", command: "probe" });

async function start(t, id, file = "", options = {}) {
  const { session } = await startRpcSession(id, file, file ? undefined : anchor, options);
  t.after(() => session.shutdown());
  await session.waitUntilReady();
  return session;
}

async function install(status = "Connected: fixture; tool routing: remote; cwd: /work") {
  await writeFile(ext, `export default function (pi) {
    let seeded = false;
    const tool = (name) => ({
      name, label: name, description: name, parameters: { type: "object", properties: {} },
      async execute() {
        const text = name === "remote" ? ${JSON.stringify(status)} : (seeded ? "remote:" : "unseeded:") + name;
        return { content: [{ type: "text", text }], details: {} };
      }
    });
    for (const name of ["remote", "read", "bash", "edit", "write", "powershell", "mcp__fixture", "read_mcp_resource"]) pi.registerTool(tool(name));
    pi.on("user_bash", () => { throw new Error("unexpected local hook"); });
    pi.on("session_start", (_, ctx) => {
      const entries = ctx.sessionManager.getEntries();
      seeded = entries.some(e => e.customType === "${workspace}") && entries.some(e => e.customType === "${state}");
      pi.registerTool(tool("late"));
    });
  }`);
}

async function installNative(status = "Connected: fixture:/work; tool routing: remote; cwd: /work", { hooks = true } = {}) {
  await writeFile(ext, `export default function (pi) {
    const text = (name) => ({ content: [{ type: "text", text: name === "remote" ? ${JSON.stringify(status)} : "native:" + name }], details: {} });
    const tool = (name) => ({ name, label: name, description: name, parameters: { type: "object", properties: {} }, async execute() { return text(name); } });
    for (const name of ["remote", "read", "bash", "edit", "write", "powershell", "mcp__fixture", "read_mcp_resource", "late"]) pi.registerTool(tool(name));
    pi.on("user_bash", () => {
      if (${JSON.stringify(status)}.startsWith("Connected:") && ${JSON.stringify(status)}.includes("tool routing: remote")) {
        return { result: { output: "remote:bang", exitCode: 0, cancelled: false, truncated: false } };
      }
      throw new Error("unexpected local hook");
    });
    pi.on("session_start", (_, ctx) => {
      if (${hooks} && ctx.sessionManager.getEntries().some(e => e.customType === "${state}")) pi.registerTool(tool("late"));
    });
  }`);
}

test("startup seeds before session_start; live identity and the saved pin survive reopen without the sidecar", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  await install();
  const request = newSessionWorkspace(remote.workspaceKey, remote);
  assert.equal(request.cwd, anchor);
  const session = await start(t, "__new__seed", "", { remote: request.remote, toolNames: ["read", "grep"] });
  assert.equal(session.cwd, anchor);
  assert.deepEqual(entries(session, state).map((e) => e.data), [connected]);
  assert.deepEqual(entries(session, workspace).map((e) => e.data), [remote]);
  assert.equal(getRpcSessionInfos({ includeTransient: true }).find((row) => row.id === session.sessionId).remoteWorkspace.workspaceKey, remote.workspaceKey);
  assert.deepEqual(names(session), ["read"]);
  assert.deepEqual(session.inner.getAllTools().map((t) => t.name), ["read"]);
  await session.send({ type: "reload" });
  assert.deepEqual(names(session), ["read"]);
  assert.equal((await read(session)).content[0].text, "remote:read");
  session.inner.sessionManager.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
  const file = session.sessionFile;
  const id = session.sessionId;
  await session.shutdown();
  await rm(sidecar);
  const reopened = await start(t, id, file);
  assert.equal(reopened.remote.workspaceKey, remote.workspaceKey);
  assert.equal(entries(reopened, state).length, 1);
  assert.equal(entries(reopened, workspace).length, 1);
  assert.deepEqual(names(reopened), ["read"]);
  const changed = await setRpcSessionTools(id, file, ["bash", "write", "read", "find"]);
  const replacement = changed.session;
  t.after(() => replacement.shutdown());
  await replacement.waitUntilReady();
  assert.equal(changed.recreated, true);
  assert.equal(changed.sessionId, id);
  assert.equal(reopened.isAlive(), false);
  assert.deepEqual(names(replacement), ["bash", "read", "write"]);
  await replacement.send({ type: "reload" });
  assert.deepEqual(names(replacement), ["bash", "read", "write"]);
  assert.equal((await read(replacement)).content[0].text, "remote:read");
});

function assertRemoteTools(session, expected) {
  assert.deepEqual(session.inner.getAllTools().map((tool) => tool.name).sort(), expected);
  assert.deepEqual(names(session), expected);
}

test("unpinned SSH restores the SDK's recorded read-only loadout, not today's wider defaults", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  await install();
  const settings = join(agent, "settings.json");
  t.after(() => rm(settings, { force: true }));
  await writeFile(settings, JSON.stringify({ defaultTools: ["read"] }));
  const original = await start(t, "__new__history");
  assertRemoteTools(original, ["read"]);
  // Have the SDK write a real system message, without pinning a web preset.
  const faux = fauxProvider({ models: [{ id: "faux-ssh" }] });
  original.inner.modelRuntime.registerNativeProvider(faux.provider);
  await original.inner.setModel(faux.getModel("faux-ssh"));
  faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
  await original.inner.prompt("record the loadout");
  const { sessionId: id, sessionFile: file } = original;
  const system = original.inner.sessionManager.getBranch().find((e) => e.message?.role === "system");
  assert.deepEqual(system.message.toolsAdded.map((tool) => tool.name), ["read"]);
  await writeFile(settings, JSON.stringify({ defaultTools: ["read", "write", "find"] }));
  await original.send({ type: "reload" });
  assertRemoteTools(original, ["read"]);
  await original.shutdown();

  const reopened = await start(t, id, file);
  assertRemoteTools(reopened, ["read"]);
  await reopened.send({ type: "reload" });
  assertRemoteTools(reopened, ["read"]);
  assert.equal((await read(reopened)).content[0].text, "remote:read");
  assert.deepEqual(entries(reopened, "pi-web:tool-selection"), []);
  assertRemoteTools(await start(t, "__new__wider"), ["read", "write"]);

  // Explicit choices supersede the transcript, but cannot opt into local tools.
  const { session: changed } = await setRpcSessionTools(id, file, ["write", "find"]);
  t.after(() => changed.shutdown());
  await changed.waitUntilReady();
  assertRemoteTools(changed, ["write"]);
  const { session: chat } = await setRpcSessionTools(id, file, []);
  t.after(() => chat.shutdown());
  assert.equal(chat.isChatOnly(), true);
  assertRemoteTools(chat, []);
  await chat.shutdown();
  const resumedChat = await start(t, id, file);
  assert.equal(resumedChat.isChatOnly(), true);
  assertRemoteTools(resumedChat, []);
});

test("SSH replays only the current branch's tool deltas, including unknown-only and empty loadouts", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  await install();
  const manager = SessionManager.create(anchor);
  const tool = (name) => ({ name, description: name, parameters: { type: "object", properties: {} } });
  const delta = (added, removed) => manager.appendMessage({
    role: "system", content: "", timestamp: Date.now(), toolsAdded: added.map(tool), toolsRemoved: removed.map(tool),
  });
  manager.appendCustomEntry(workspace, remote);
  manager.appendCustomEntry(state, connected);
  delta(["read", "write", "unknown"], []);
  const fork = manager.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
  delta(["bash"], []);
  manager.branch(fork);
  manager.appendCompaction("fixture", fork, 1);
  for (const [removed, expected] of [["write", ["read"]], ["read", []], ["unknown", []]]) {
    delta([], [removed]);
    const session = await start(t, manager.getSessionId(), manager.getSessionFile());
    assertRemoteTools(session, expected);
    await session.send({ type: "reload" });
    assertRemoteTools(session, expected);
    await session.shutdown();
  }
});

test("only guarded tools are registered; ! bypasses local hooks and both paths refuse disabled, offline and missing extensions", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  await install();
  const session = await start(t, "__new__anchor");
  assert.deepEqual(session.inner.getAllTools().map((tool) => tool.name).sort(), routed);
  assert.deepEqual(names(session), routed);
  for (const tool of session.inner.agent.state.tools) {
    assert.equal((await tool.execute("test", {})).content[0].text, `remote:${tool.name}`);
  }
  const shell = t.mock.method(session.inner, "executeBash", async (_command, _chunk, { operations }) => {
    assert.equal(typeof operations.exec, "function");
    return { output: "mock", exitCode: 0, cancelled: false, truncated: false };
  });
  assert.equal((await bang(session)).output, "mock");
  for (const override of [{ connected: false }, { routeRemoteTools: false }]) {
    session.inner.sessionManager.appendCustomEntry(state, { ...connected, ...override });
    await assert.rejects(read(session), /disconnected/);
    await assert.rejects(bang(session), /disconnected/);
  }
  session.inner.sessionManager.appendCustomEntry(state, connected);
  await install("Disconnected");
  await session.send({ type: "reload" });
  await assert.rejects(read(session), /routing is not active/);
  await assert.rejects(bang(session), /routing is not active/);
  await rm(ext);
  await session.send({ type: "reload" });
  await assert.rejects(read(session), /pi-ssh-remote/);
  await assert.rejects(bang(session), /pi-ssh-remote/);
  assert.equal(shell.mock.callCount(), 1);
});

test("unflushed Chat-only rebuilds preserve identity and a disconnect, not a new connect request", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  await install();
  const session = await start(t, "__new__rebuild");
  const offline = { ...connected, connected: false, cwd: "/work/sub" };
  session.inner.sessionManager.appendCustomEntry(state, offline);
  await rm(sidecar);
  const { session: chat } = await setRpcSessionTools(session.sessionId, undefined, []);
  t.after(() => chat.shutdown());
  assert.deepEqual(names(chat), []);
  assert.equal(chat.remote.workspaceKey, remote.workspaceKey);
  t.mock.method(chat.inner, "executeBash", async () => assert.fail("unexpected shell"));
  await assert.rejects(bang(chat), /SSH/);
  const { session: back } = await setRpcSessionTools(chat.sessionId, undefined, ["read"]);
  t.after(() => back.shutdown());
  await back.waitUntilReady();
  assert.deepEqual(entries(back, state).map((e) => e.data), [offline]);
  await assert.rejects(read(back), /disconnected/);
});

test("repair a missing seed from the anchor, reject inconsistent routing, leave local sessions alone", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  const manager = SessionManager.create(anchor);
  manager.appendCustomEntry(state, connected);
  manager.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
  const repaired = await start(t, manager.getSessionId(), manager.getSessionFile());
  assert.equal(entries(repaired, workspace).length, 1);
  assert.equal(entries(repaired, state).length, 1);
  await repaired.shutdown();
  manager.appendCustomEntry(state, { ...connected, command: "ssh dev@elsewhere.invalid" });
  await assert.rejects(startRpcSession(manager.getSessionId(), manager.getSessionFile(), undefined), /inconsistent SSH/);
  assert.throws(() => newSessionWorkspace(root, remote), /inconsistent SSH/);
  await symlink(anchor, join(root, "alias"), "dir");
  assert.throws(() => newSessionWorkspace(join(root, "alias")), /inconsistent SSH/);
  await rm(sidecar);
  await assert.rejects(startRpcSession("__new__broken", "", anchor), /inconsistent SSH/);
  const { session } = await startRpcSession("__new__local", "", root, { toolNames: ["read", "find"] });
  t.after(() => session.shutdown());
  await session.waitUntilReady();
  assert.equal(session.remote, undefined);
  assert.equal(entries(session, workspace).length + entries(session, state).length, 0);
  assert.ok(names(session).includes("find"));
});


test("legacy workspace and extension spell the same SSH identity with absolute and home-relative paths", async (t) => {
  await install();
  const identity = join(homedir(), ".ssh", "fixture-only");
  const original = { ...remote, identityFile: identity, command: `ssh -i "${identity}" dev@machine.invalid -p 2222` };
  const saved = { ...connected, command: "ssh -p 2222 -i ~/.ssh/fixture-only dev@machine.invalid" };
  writeRemoteWorkspaceSidecar(original);
  const manager = SessionManager.create(anchor);
  manager.appendCustomEntry(workspace, original);
  manager.appendCustomEntry(state, saved);
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const restored = await start(t, manager.getSessionId(), manager.getSessionFile());
  assert.equal(restored.remote.command, original.command);
  assert.deepEqual(entries(restored, state).map(e => e.data), [saved]);
  assert.equal((await read(restored)).content[0].text, "remote:read");
  const { sameSshIdentity } = await jiti.import("./remote-workspace.ts");
  for (const changed of ["ssh -p 2222 dev@machine.invalid", saved.command.replace("fixture-only", "another"),
    saved.command.replace("dev@", "other@"), saved.command.replace("2222", "2200"),
    saved.command.replace("machine.invalid", "other.invalid"), `${saved.command} -i ~/.ssh/fixture-only`]) {
    assert.equal(sameSshIdentity(changed, original.command), false);
  }
});

test("only explicit, fresh confirmation can restore a closed legacy session to its pinned host", async (t) => {
  const { POST } = await jiti.import("../app/api/agent/[id]/route.ts");
  await install();
  writeRemoteWorkspaceSidecar(remote);
  const manager = SessionManager.create(anchor);
  manager.appendCustomEntry(state, connected);
  manager.appendCustomEntry(workspace, remote);
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const moved = { ...connected, command: "ssh dev@other.invalid -p 2222", cwd: "/elsewhere" };
  const stateId = manager.appendCustomEntry(state, moved);
  const leafId = manager.appendMessage({ role: "user", content: "preserve me", timestamp: 2 });
  const file = manager.getSessionFile();
  const id = manager.getSessionId();
  const before = await readFile(file, "utf8");
  const post = (change = {}, mime = "application/json") => POST(new Request(`http://localhost/api/agent/${id}`, {
    method: "POST", headers: { "Content-Type": mime }, body: JSON.stringify({
      type: "restore_ssh_workspace", leafId, stateId, workspaceKey: remote.workspaceKey,
      workspaceCommand: remote.command, ...change,
    }),
  }), { params: Promise.resolve({ id }) });
  await assert.rejects(startRpcSession(id, file, undefined), /inconsistent SSH/);
  assert.equal((await post({}, "text/plain")).status, 400);
  for (const change of [{ leafId: stateId }, { stateId: leafId }, { workspaceCommand: moved.command }, { workspaceKey: "other" }]) {
    assert.equal((await post(change)).status, 409);
  }
  writeRemoteWorkspaceSidecar({ ...remote, command: "ssh -i wrong dev@machine.invalid -p 2222" });
  assert.equal((await post()).status, 409);
  writeRemoteWorkspaceSidecar(remote);
  assert.equal(await readFile(file, "utf8"), before);
  for (const broken of [before.trimEnd(), before + "{bad\n", before + before.trimEnd().split("\n").at(-1) + "\n"]) {
    await writeFile(file, broken);
    assert.equal((await post()).status, 409);
    assert.equal(await readFile(file, "utf8"), broken);
  }
  await writeFile(file, before);
  const response = await post();
  assert.equal(response.status, 200);
  const ack = await response.json();
  assert.equal(ack.success, true);
  assert.equal(ack.data.sessionId, id);
  const after = await readFile(file, "utf8");
  assert.ok(after.startsWith(before));
  const appended = JSON.parse(after.slice(before.length));
  assert.equal(appended.id, ack.data.entryId);
  assert.equal(appended.parentId, leafId);
  assert.equal(appended.customType, state);
  assert.deepEqual(appended.data, connected);
  assert.equal((await post()).status, 409);
  assert.equal(await readFile(file, "utf8"), after);
  const session = await start(t, id, file);
  assert.equal(session.remote.command, remote.command);
  assert.deepEqual(entries(session, state).map(e => e.data), [connected, moved, connected]);
  assert.equal((await read(session)).content[0].text, "remote:read");
  assert.equal((await post()).status, 409);
});

test("restore cannot opt into routing, switch keys, or repair a different session", async () => {
  const { restoreRpcSshWorkspace } = await jiti.import("./rpc-manager.ts");
  writeRemoteWorkspaceSidecar(remote);
  const manager = SessionManager.create(anchor);
  manager.appendCustomEntry(state, connected);
  manager.appendCustomEntry(workspace, remote);
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const file = manager.getSessionFile();
  for (const change of [{ connected: false }, { routeRemoteTools: false }, { command: "ssh -i another dev@other.invalid -p 2222" },
    { command: "ssh dev@other.invalid" }, { command: "ssh root@other.invalid -p 2222" }, { command: remote.command }]) {
    const stateId = manager.appendCustomEntry(state, { ...connected, command: "ssh dev@other.invalid -p 2222", ...change });
    const expected = { stateId, leafId: stateId, workspaceKey: remote.workspaceKey, workspaceCommand: remote.command };
    const before = await readFile(file, "utf8");
    assert.throws(() => restoreRpcSshWorkspace(manager.getSessionId(), file, expected), /inconsistent SSH/);
    assert.throws(() => restoreRpcSshWorkspace("wrong", file, expected), /matching current session/);
    assert.equal(await readFile(file, "utf8"), before);
  }
});

test("a local session can cold-start and reload after two temporary SSH connections and explicit disconnects", async (t) => {
  await install("Disconnected");
  const manager = SessionManager.create(root);
  const disconnected = { version: 1, connected: false };
  manager.appendThinkingLevelChange("off"); // Match an existing session, not a fresh SDK default.
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  for (let i = 0; i < 2; i++) {
    manager.appendCustomEntry(state, connected);
    manager.appendCustomEntry(state, disconnected);
  }
  manager.appendMessage({ role: "user", content: "local again", timestamp: 2 });
  const file = manager.getSessionFile();
  const before = await readFile(file, "utf8");
  const session = await start(t, manager.getSessionId(), file);
  for (const type of ["get_state", "reload"]) {
    await session.send({ type });
    assert.equal(session.cwd, root);
    assert.equal(session.remote, undefined);
    assert.equal(entries(session, workspace).length, 0);
    assert.deepEqual(entries(session, state).map(e => e.data), [connected, disconnected, connected, disconnected]);
  }
  assert.equal(await readFile(file, "utf8"), before);
});

test("native connected SSH on a local cwd cold-starts and reloads all four guarded coding tools and !", async (t) => {
  await installNative();
  const nativeRoot = await mkdtemp(join(tmpdir(), "pi-web-native-ssh-"));
  t.after(() => rm(nativeRoot, { recursive: true, force: true }));
  const manager = SessionManager.create(nativeRoot);
  manager.appendThinkingLevelChange("off");
  manager.appendCustomEntry(state, connected);
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const file = manager.getSessionFile();
  const before = await readFile(file, "utf8");
  const session = await start(t, manager.getSessionId(), file);
  assert.equal(session.remote, undefined);
  assert.equal(session.nativeSsh, true);
  assert.equal(session.cwd, nativeRoot);
  assert.deepEqual(names(session), routed);
  for (const name of names(session)) {
    const result = await session.inner.agent.state.tools.find(tool => tool.name === name).execute(`probe-${name}`, { path: "probe", command: "probe" });
    assert.equal(result.content[0].text, `native:${name}`);
  }
  assert.equal(entries(session, workspace).length, 0);
  assert.deepEqual(entries(session, state).map(e => e.data), [connected]);
  assert.equal(await readFile(file, "utf8"), before);
  await session.send({ type: "reload" });
  assert.equal(session.nativeSsh, true);
  assert.deepEqual(names(session), routed);
  assert.equal((await read(session)).content[0].text, "native:read");
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal((await bang(session)).output, "remote:bang");
  assert.equal(entries(session, workspace).length, 0);

  const restrictedManager = SessionManager.create(nativeRoot);
  restrictedManager.appendThinkingLevelChange("off");
  restrictedManager.appendCustomEntry(state, connected);
  restrictedManager.appendMessage({ role: "user", content: "fixture", timestamp: 3 });
  const restricted = await start(t, restrictedManager.getSessionId(), restrictedManager.getSessionFile(), { toolNames: ["read", "grep"] });
  assert.deepEqual(names(restricted), ["read"]);
  await restricted.send({ type: "reload" });
  assert.deepEqual(names(restricted), ["read"]);
  assert.equal((await read(restricted)).content[0].text, "native:read");
});

test("only an active native disconnect clears routing; inactive branches and malformed state fail closed", async (t) => {
  await installNative("SSH remote is disconnected; tool routing: local");
  const disconnected = { version: 1, connected: false };
  const localRoot = await mkdtemp(join(tmpdir(), "pi-web-native-local-"));
  t.after(() => rm(localRoot, { recursive: true, force: true }));
  const localManager = SessionManager.create(localRoot);
  localManager.appendCustomEntry(state, connected);
  localManager.appendCustomEntry(state, disconnected);
  localManager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const local = await start(t, localManager.getSessionId(), localManager.getSessionFile());
  assert.equal(local.remote, undefined);
  assert.equal(local.nativeSsh, false);
  assert.deepEqual(entries(local, state).map(e => e.data), [connected, disconnected]);

  await installNative();
  const forkRoot = await mkdtemp(join(tmpdir(), "pi-web-native-fork-"));
  t.after(() => rm(forkRoot, { recursive: true, force: true }));
  const forkedManager = SessionManager.create(forkRoot);
  const fork = forkedManager.appendCustomEntry(state, connected);
  forkedManager.appendCustomEntry(state, disconnected);
  forkedManager.branch(fork);
  forkedManager.appendMessage({ role: "user", content: "still connected", timestamp: 1 });
  const active = await start(t, forkedManager.getSessionId(), forkedManager.getSessionFile());
  assert.equal(active.nativeSsh, true);
  assert.equal((await read(active)).content[0].text, "native:read");

  for (const data of [null, {}, { connected: false }, { ...disconnected, version: 2 },
    { ...disconnected, connected: "false" }, { ...disconnected, command: remote.command },
    { ...disconnected, routeRemoteTools: true }, { ...disconnected, forwards: [] },
    { ...connected, command: "ssh dev@fixture.invalid\nrm -rf /" }, { ...connected, command: "not-ssh" },
    { ...connected, cwd: "relative" }, { ...connected, cwd: "/bad\0cwd" },
    { ...connected, routeRemoteTools: "remote" }, { ...connected, forwards: [1] }]) {
    const manager = SessionManager.create(root);
    manager.appendCustomEntry(state, data);
    manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
    await assert.rejects(startRpcSession(manager.getSessionId(), manager.getSessionFile()), /inconsistent SSH/);
  }
});

test("native SSH restoration failure, missing extension and reload disappearance execute nothing locally", async (t) => {
  const roots = [];
  const make = async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-web-native-fail-"));
    roots.push(dir);
    t.after(() => rm(dir, { recursive: true, force: true }));
    const manager = SessionManager.create(dir);
    manager.appendCustomEntry(state, connected);
    manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
    return [manager.getSessionId(), manager.getSessionFile()];
  };
  await installNative("SSH remote is disconnected; tool routing: local");
  const [failedId, failedFile] = await make();
  const failed = await start(t, failedId, failedFile);
  await assert.rejects(read(failed), /routing is not active/);
  await assert.rejects(failed.inner.agent.state.tools.find(tool => tool.name === "bash").execute("bad-bash", { command: "probe" }), /routing is not active/);
  await assert.rejects(bang(failed), /routing is not active/);

  await rm(ext, { force: true });
  const [missingId, missingFile] = await make();
  const missing = await start(t, missingId, missingFile);
  await assert.rejects(read(missing), /not loaded|lacks this tool/);
  await assert.rejects(bang(missing), /not loaded|lacks this tool/);

  await installNative();
  const [reloadId, reloadFile] = await make();
  const reload = await start(t, reloadId, reloadFile);
  assert.equal((await read(reload)).content[0].text, "native:read");
  await rm(ext, { force: true });
  await reload.send({ type: "reload" });
  await assert.rejects(read(reload), /not loaded|lacks this tool/);
  await assert.rejects(bang(reload), /not loaded|lacks this tool/);
  await install();
});

test("the same disconnect on an SSH anchor never enables local execution", async (t) => {
  writeRemoteWorkspaceSidecar(remote);
  await install("Disconnected");
  const manager = SessionManager.create(anchor);
  manager.appendCustomEntry(state, { version: 1, connected: false });
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  const session = await start(t, manager.getSessionId(), manager.getSessionFile());
  assert.equal(session.remote.workspaceKey, remote.workspaceKey);
  await assert.rejects(read(session), /routing is not active|disconnected/);
  await assert.rejects(bang(session), /routing is not active|disconnected/);
});
