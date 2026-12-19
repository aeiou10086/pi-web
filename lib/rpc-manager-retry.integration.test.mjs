import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { createWebNotifier } from "../integrations/pi-mac-notify/web/notify.js";

// Real SDK event order and prompt admission; no external provider, OS notifications or user files.
const root = await mkdtemp(join(tmpdir(), "web-retry-"));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_OFFLINE = "1";
test.after(() => rm(root, { recursive: true, force: true }));
const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
const throttle = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit exceeded" });
const answer = () => fauxAssistantMessage("fixture done");

async function setup(t, replies, delayMs = 30_000, maxRetries = 1) {
  const notifications = [], retries = [], settled = [];
  const waiting = Promise.withResolvers();
  const faux = fauxProvider({ models: [{ id: "retry-test" }] });
  faux.setResponses(replies);
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries, baseDelayMs: delayMs,
    maxAgentDelayMs: delayMs, provider: { maxRetries: 0 } }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [(pi) => {
      pi.registerTool({ name: "probe", label: "probe", description: "fixture only", parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
      });
      createWebNotifier(pi, { role: "prod", send: async ({ title }) => { notifications.push(title); return "submitted"; } });
    }],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime, model: faux.getModel("retry-test"),
    sessionManager: SessionManager.inMemory(root), settingsManager, resourceLoader });
  const wrapper = new AgentSessionWrapper(session, { suppressCompletionNotifications: true });
  t.after(async () => { await session.abort(); wrapper.destroy(); });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  wrapper.onEvent((event) => {
    if (event.type === "auto_retry_start") waiting.resolve();
    if (event.type === "auto_retry_end") retries.push(event.success);
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  const send = (message, extra = {}) => wrapper.send({ type: "prompt", message, ...extra });
  const state = () => wrapper.send({ type: "get_state" });
  const users = () => session.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "user").length;
  await send("first");
  await waiting.promise;
  return { wrapper, session, send, state, users, retries, settled, notifications };
}

for (const success of [true, false]) {
  test(`automatic retry ${success ? "recovers and notifies exactly once" : "exhausts and stays silent"}`, { timeout: 10000 }, async t => {
    const run = await setup(t, [throttle(), success ? answer() : throttle()], 25);
    await run.session.waitForIdle();
    assert.deepEqual(run.retries, [success]);
    assert.equal(run.users(), 1);
    assert.equal(run.notifications.length, success ? 1 : 0);
    assert.equal((await run.state()).autoRetry, null);
  });
}

test("retry state survives a fresh status read; Stop cancels the retry and delivers queued messages", { timeout: 10000 }, async t => {
  const run = await setup(t, [throttle(), answer(), answer()]);
  const status = await run.state();
  assert.equal(status.autoRetry.attempt, 1);
  assert.equal(status.autoRetry.maxAttempts, 1);
  assert.ok(status.autoRetry.elapsedMs >= 0);
  assert.equal(JSON.stringify(status.autoRetry).includes("429"), false);
  await run.send("change", { streamingBehavior: "steer" });
  await run.send("later", { streamingBehavior: "followUp" });
  await assert.rejects(run.send("do not take over"), /queued messages/);
  assert.equal((await run.state()).autoRetry.attempt, 1);
  // The web Stop cancels the sleeping retry and delivers the queued messages as fresh prompts.
  assert.deepEqual(await run.wrapper.send({ type: "abort" }), null);
  await run.session.waitForIdle();
  assert.equal((await run.state()).autoRetry, null);
  assert.equal(run.users(), 3);
  // The preempted retry's run settles as aborted; both delivered prompts settle complete.
  assert.deepEqual(run.settled, [true, false]);
  assert.deepEqual(run.retries, [false]);
  assert.deepEqual(run.notifications, []);
});

test("only a fresh plain prompt interrupts the sleeping retry, never a switch continuation", { timeout: 10000 }, async t => {
  const run = await setup(t, [throttle(), answer()]);
  assert.equal((await run.send("继续", { resumeAfterSwitchFrom: "stale" })).resumed, false);
  assert.ok(run.session.isRetrying);
  await run.send("second");
  await run.session.waitForIdle();
  assert.deepEqual(run.retries, [false]);
  assert.deepEqual(run.settled, [true, false]);
  assert.equal(run.session.getLastAssistantText(), "fixture done");
  assert.equal(run.users(), 2);
  assert.equal(run.notifications.length, 1);
  assert.equal((await run.state()).autoRetry, null);
});


test("a real tool turn and two consecutive omitted retry attempts still announce one success", { timeout: 10000 }, async t => {
  const tool = fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" });
  const run = await setup(t, [tool, throttle(), throttle(), answer()], 25, 2);
  await run.session.waitForIdle();
  assert.deepEqual(run.retries, [true]);
  assert.deepEqual(run.settled, [false]);
  assert.equal(run.session.getLastAssistantText(), "fixture done");
  assert.equal(run.session.sessionManager.getBranch().filter(e => e.message?.stopReason === "error").length, 2);
  assert.equal(run.notifications.length, 1);
});

test("a delivered steer during a retry is part of the same successful task", { timeout: 10000 }, async t => {
  const run = await setup(t, [throttle(), answer()], 400);
  await run.send("change", { streamingBehavior: "steer" });
  await run.session.waitForIdle();
  assert.deepEqual(run.retries, [true]);
  assert.equal(run.users(), 2);
  assert.equal(run.notifications.length, 1);
});
