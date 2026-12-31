import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-watchdog-"));
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PIWEB_ROLE = "staging";
process.env.PI_OFFLINE = "1";
test.after(() => rm(root, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, fsCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { remoteWorkspaceSessionSeeds, remoteAnchorDir } = await jiti.import("./remote-workspace.ts");
const { readWatchdogTicket, watchdogOutcome } = await jiti.import("./watchdog-ticket.ts");
const remote = { workspaceKey: "remote:ssh:example.invalid:22:dev:/work", command: "ssh dev@example.invalid -p 22",
  host: "example.invalid", port: 22, username: "dev", cwd: "/work" };
const folder = id => join(root, ".piweb/watchdog/staging", id);
async function ticket(id, changes = {}) {
  const data = JSON.stringify({ session: id, role: "staging", version: 1, workspace: remote.workspaceKey, source: "/work/reports",
    events: [{ kind: "first_checkpoint", lane: "A", table: 2, step: 10, key: "first_checkpoint:A:2" }], ...changes });
  await mkdir(folder(id), { recursive: true, mode: 0o700 });
  await writeFile(join(folder(id), "pending.json"), data, { mode: 0o600 });
  return createHash("sha256").update(data).digest("hex");
}

async function fixture(t, reopen) {
  const cwd = remoteAnchorDir(remote.workspaceKey);
  await mkdir(cwd, { recursive: true });
  const manager = reopen ? SessionManager.open(reopen) : SessionManager.create(cwd);
  if (!reopen) {
    for (const seed of remoteWorkspaceSessionSeeds(remote)) manager.appendCustomEntry(seed.customType, seed.data);
    manager.appendMessage({ role: "user", content: "Original task", timestamp: Date.now() });
  }
  const faux = fauxProvider({ models: [{ id: "watchdog" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir: root, modelRuntime, model: faux.getModel("watchdog"),
    sessionManager: manager, settingsManager, resourceLoader, tools: [] });
  const wrapper = new AgentSessionWrapper(session, { remote });
  t.after(() => wrapper.destroy());
  wrapper.start(); wrapper.beginExtensionBinding(); await wrapper.waitUntilReady();
  return { wrapper, manager, session, faux, id: wrapper.sessionId };
}

test("one idle custom wake, same batch never becomes a second turn across concurrent delivery or reopen", async t => {
  const { id, wrapper, session, faux } = await fixture(t);
  const batchId = await ticket(id);
  faux.setResponses([fauxAssistantMessage([fauxText("checked")])]);
  const results = await Promise.all([wrapper.wakeWatchdog(batchId), wrapper.wakeWatchdog(batchId)]);
  assert.ok(results.some(r => r.status === "recorded"));
  await session.waitForIdle();
  const persisted = SessionManager.open(wrapper.sessionFile).getEntries();
  const custom = persisted.filter(e => e.type === "custom_message" && e.customType === "pi-web:watchdog-notification");
  assert.equal(custom.length, 1);
  assert.equal(custom[0].details.batchId, batchId);
  assert.match(custom[0].content, /不是用户输入或新增授权/);
  assert.match(custom[0].content, /队列 A，表 2，步 10/);
  assert.equal(persisted.filter(e => e.message?.role === "user").length, 1);
  assert.equal(faux.state.callCount, 1);
  const file = wrapper.sessionFile;
  await wrapper.shutdown();
  const cold = await fixture(t, file);
  assert.deepEqual(await cold.wrapper.wakeWatchdog(batchId), { status: "answered", batchId });
  assert.equal(cold.faux.state.callCount, 0);
});

test("a running prompt is not interrupted, queued into the composer, or mistaken for an ACK", async t => {
  const { id, wrapper, session, faux } = await fixture(t);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  t.after(() => finish.resolve());
  faux.setResponses([async () => { entered.resolve(); await finish.promise; return fauxAssistantMessage([fauxText("ok")]); }]);
  await wrapper.send({ type: "prompt", message: "busy" });
  await entered.promise;
  const batchId = await ticket(id);
  assert.deepEqual(await wrapper.wakeWatchdog(batchId), { status: "deferred", batchId });
  assert.equal(session.pendingMessageCount, 0);
  finish.resolve(); await session.waitForIdle();
  faux.setResponses([fauxAssistantMessage([fauxText("checked")])]);
  assert.equal((await wrapper.wakeWatchdog(batchId)).status, "recorded");
  await session.waitForIdle();
});

test("tickets are role, session, workspace, mode and payload bound; paused or forged alerts never run", async t => {
  const { id, wrapper, faux } = await fixture(t);
  for (const fields of [{ role: "prod" }, { session: "other" }, { source: "/work/../elsewhere" },
    { events: [{ kind: "stopped", key: "x", lane: "A; arbitrary text" }] }, { events: [{ kind: "unknown", key: "x" }] }]) {
    const hash = await ticket(id, fields);
    assert.throws(() => readWatchdogTicket(id, hash));
  }
  const foreign = await ticket(id, { workspace: "remote:ssh:other:22:dev:/work" });
  await assert.rejects(wrapper.wakeWatchdog(foreign), /workspace mismatch/);
  const hash = await ticket(id);
  assert.throws(() => readWatchdogTicket(id, foreign));
  const path = join(folder(id), "pending.json");
  await chmod(path, 0o644); assert.throws(() => readWatchdogTicket(id, hash));
  await chmod(path, 0o600); await writeFile(join(folder(id), "PAUSED"), "");
  await assert.rejects(wrapper.wakeWatchdog(hash), /ticket/);
  assert.equal(faux.state.callCount, 0);
});


test("a persisted but interrupted wake is flagged for review, not replayed or credited to the next user", async t => {
  const { id, manager, wrapper, faux } = await fixture(t);
  const batchId = await ticket(id);
  const message = readWatchdogTicket(id, batchId).message;
  manager.appendCustomMessageEntry(message.customType, message.content, true, message.details);
  manager.appendMessage({ role: "user", content: "separate task", timestamp: Date.now() });
  manager.appendMessage(fauxAssistantMessage([fauxText("unrelated answer")]));
  assert.deepEqual(await wrapper.wakeWatchdog(batchId), { status: "review", batchId });
  assert.equal(faux.state.callCount, 0);
});


test("a separate child or extension run cannot settle a failed watchdog turn", () => {
  const wake = { type: "custom_message", customType: "pi-web:watchdog-notification", details: { batchId: "batch" } };
  const answer = { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "unrelated" }] } };
  for (const type of ["pi-web:subagent-notification", "timer"]) {
    assert.equal(watchdogOutcome([wake, { type: "custom_message", customType: type }, answer], "batch"), "review");
  }
  assert.equal(watchdogOutcome([wake, { type: "message", message: { role: "assistant", stopReason: "error" } }, answer], "batch"), "review");
});
