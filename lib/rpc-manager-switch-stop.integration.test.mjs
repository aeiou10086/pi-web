import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-switch-stop-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rm(agentDir, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper, getInterruptedTurnUserEntryId } = await jiti.import("./rpc-manager.ts");
const resume = ({ userEntryId }) => ({ type: "prompt", message: "继续", resumeAfterSwitchFrom: userEntryId });
const messages = (manager) => manager.getBranch().filter((entry) => entry.type === "message");
const stopped = (manager) => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "pi-web:switch-stop");

// The SDK settles an aborted turn's aftermath (the backfilled tool result, or
// the aborted assistant) across several detached event hops before the final
// JSONL append happens. `release.resolve()` only settles this test's tool
// await, so a direct SessionManager.open(file) right after can read the file
// before the aftermath lands — on loaded runners the read wins that race.
// Poll the file tail until it stops changing, then judge (and describe) the
// settled branch instead of a half-written one.
const describeBranchTail = (branch) => branch.slice(-2)
  .map((entry) => entry.type === "message" ? `message:${entry.message.role}` : entry.type === "custom" ? `custom:${entry.customType}` : entry.type)
  .join(" | ");

async function waitForStableFileTail(file, { timeoutMs = 4000, stepMs = 25, stableReads = 3 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const read = () => describeBranchTail(SessionManager.open(file).getBranch());
  let tail = read();
  let unchanged = 1;
  while (unchanged < stableReads && Date.now() < deadline) {
    await delay(stepMs);
    const next = read();
    unchanged = next === tail ? unchanged + 1 : 1;
    tail = next;
  }
  return tail;
}

async function setup(t, manager = SessionManager.create(agentDir)) {
  const cwd = manager.getCwd();
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const extension = (pi) => {
    pi.registerTool({
      name: "wait", label: "wait", description: "waits", parameters: { type: "object", properties: {} },
      async execute(_id, _params, signal) {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await release.promise; // May outlive Stop and even the process retiring this wrapper.
        return { content: [{ type: "text", text: "tool finished" }], details: undefined };
      },
    });
  };
  const faux = fauxProvider({ models: [{ id: "switch-stop" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, extensionFactories: [extension], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel("switch-stop"), sessionManager: manager, settingsManager, resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => { release.resolve(); wrapper.destroy(); });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  const runTool = async (message) => {
    faux.setResponses([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]);
    await wrapper.send({ type: "prompt", message });
    await started.promise;
    return wrapper.switchResumeCandidate();
  };
  const users = () => session.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : m.content[0].text);
  return { wrapper, session, manager, faux, runTool, users, aborted: aborted.promise, release: release.resolve };
}

test("Stop fences a captured tool turn before it drains, across reopen, but not the next interruption", { timeout: 12000 }, async (t) => {
  const live = await setup(t);
  const snap = await live.runTool("start");
  assert.ok(snap);
  const file = live.wrapper.sessionFile;
  const original = messages(SessionManager.open(file));
  assert.equal(original.at(-1).message.stopReason, "toolUse");
  await live.wrapper.send({ type: "prompt", message: "draft", streamingBehavior: "steer" });
  assert.equal(live.wrapper.switchResumeCandidate(), null);
  const stop = live.wrapper.send({ type: "abort" });
  await live.aborted;
  const draining = SessionManager.open(file);
  assert.deepEqual(messages(draining), original);
  assert.equal(getInterruptedTurnUserEntryId(draining.getBranch()), null);
  const again = live.wrapper.send({ type: "abort" });
  live.release();
  // The web Stop delivers the queued steer "draft" as a fresh prompt once the run unwinds.
  live.faux.setResponses([fauxAssistantMessage([fauxText("post-stop")])]);
  assert.equal(await stop, null);
  assert.equal(await again, null);
  await live.session.waitForIdle();
  assert.deepEqual(live.users(), ["start", "draft"]);
  await live.wrapper.shutdown();

  // release.resolve() only settles the tool; wait for the SDK aftermath to
  // settle the file before reopening it, and keep the observed tail for the
  // assertion messages below.
  const settledTail = await waitForStableFileTail(file);
  const cold = await setup(t, SessionManager.open(file));
  assert.deepEqual(messages(cold.manager).slice(0, original.length), original);
  // The fence owns the ordering, not the SDK: it must backfill the released
  // tool's result, and may then append an aborted-turn assistant epilogue
  // (slow runners do this deterministically). Do not assert the tail order.
  const fenced = messages(cold.manager).slice(original.length);
  assert.ok(
    fenced.some((entry) => entry.message.role === "toolResult"),
    `the SDK aftermath must backfill the released tool's result before the cold reopen; cold branch tail: ${describeBranchTail(cold.manager.getBranch())} (tail as settled before reopen: ${settledTail})`,
  );
  assert.deepEqual(stopped(cold.manager).map((entry) => entry.data.userEntryId), [snap.userEntryId]);
  assert.equal(getInterruptedTurnUserEntryId(cold.manager.getBranch()), null);
  for (let i = 0; i < 2; i++) assert.equal((await cold.wrapper.send(resume(snap))).resumed, false);
  assert.equal(cold.faux.state.callCount, 0);
  assert.deepEqual(cold.users(), ["start", "draft"]);

  const next = await cold.runTool("next");
  assert.ok(next);
  assert.notEqual(next.userEntryId, snap.userEntryId);
  // Save the exact prefix a process interruption would leave; clean up the live tool separately.
  const cut = join(agentDir, "interrupted.jsonl");
  await copyFile(file, cut);
  const cleanup = cold.wrapper.send({ type: "abort" });
  cold.release();
  await cleanup;
  await cold.wrapper.shutdown();
  const restarted = await setup(t, SessionManager.open(cut));
  restarted.faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
  assert.equal((await restarted.wrapper.send(resume(snap))).resumed, false);
  assert.equal(await restarted.wrapper.send(resume(next)), null);
  await restarted.session.waitForIdle();
  assert.equal((await restarted.wrapper.send(resume(next))).resumed, false);
  assert.equal(restarted.faux.state.callCount, 1);
  assert.deepEqual(restarted.users(), ["start", "draft", "next", "继续"]);
});

test("a new prompt's message_end cannot snapshot the previous unfinished user before SDK append", { timeout: 12000 }, async (t) => {
  const manager = SessionManager.create(agentDir);
  const old = manager.appendMessage({ role: "user", content: "same", timestamp: Date.now() });
  const live = await setup(t, manager);
  const early = [];
  live.wrapper.onEvent((event) => {
    if (event.type === "message_end" && event.message.role === "user") {
      early.push([getInterruptedTurnUserEntryId(manager.getBranch()), live.wrapper.switchResumeCandidate()]);
    }
  });
  const current = await live.runTool("same");
  assert.deepEqual(early, [[old, null]]);
  assert.ok(current && current.userEntryId !== old);
  const stop = live.wrapper.send({ type: "abort" });
  live.release();
  await stop;
  assert.deepEqual(stopped(manager).map((entry) => entry.data.userEntryId), [current.userEntryId]);
});

test("a user landing during Stop is not marked by the previous snapshot", { timeout: 12000 }, async (t) => {
  const live = await setup(t);
  const snap = await live.runTool("start");
  assert.ok(snap);
  const stop = live.wrapper.send({ type: "abort" });
  // As with pi completing a synchronous append after a message_end listener returns.
  const next = live.manager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
  live.release();
  await stop;
  await live.session.waitForIdle();
  const settledTail = await waitForStableFileTail(live.wrapper.sessionFile);
  assert.deepEqual(stopped(live.manager), []);
  live.manager.appendCustomEntry("pi-web:switch-stop", { version: 1, userEntryId: snap.userEntryId });
  const reopened = SessionManager.open(live.wrapper.sessionFile);
  // Mirror the wrapper's contract (getInterruptedTurnUserEntryId): the landing
  // user owns the turn, unless the SDK aftermath appended the aborted-turn
  // assistant epilogue after them, which closes the turn on slow runners.
  const reopenedBranch = reopened.getBranch();
  const lastMessageEntry = [...reopenedBranch].reverse().find((entry) => entry.type === "message");
  const epilogueEnded = lastMessageEntry?.message.role === "assistant" && lastMessageEntry.message.stopReason !== "toolUse";
  assert.equal(getInterruptedTurnUserEntryId(reopenedBranch), epilogueEnded ? null : next,
    `the user landing during Stop must own the interrupted turn once the snapshot is stop-marked, unless the SDK epilogue ended it; reopened branch tail: ${describeBranchTail(reopenedBranch)} (tail as settled: ${settledTail})`);
});

test("failed Stop metadata cannot prevent abort or lose the queued follow-up", { timeout: 12000 }, async (t) => {
  const live = await setup(t);
  const snap = await live.runTool("start");
  assert.ok(snap);
  await live.wrapper.send({ type: "prompt", message: "later", streamingBehavior: "followUp" });
  let signalledBeforeWrite = false;
  const append = t.mock.method(live.manager, "appendCustomEntry", () => {
    signalledBeforeWrite = live.session.agent.signal?.aborted;
    throw new Error("disk full");
  });
  const stop = live.wrapper.send({ type: "abort" });
  await live.aborted;
  live.release();
  // The queued follow-up is delivered, not returned: the failed Stop record may not lose it.
  live.faux.setResponses([fauxAssistantMessage([fauxText("post-stop")])]);
  assert.equal(await stop, null);
  assert.equal(append.mock.callCount(), 1);
  assert.equal(signalledBeforeWrite, true);
  await live.session.waitForIdle();
  assert.equal(getInterruptedTurnUserEntryId(live.manager.getBranch()), null);
  assert.equal((await live.wrapper.send(resume(snap))).resumed, false);
  assert.deepEqual(live.users(), ["start", "later"]);
  const file = live.wrapper.sessionFile;
  await live.wrapper.shutdown();
  const reopened = await setup(t, SessionManager.open(file));
  assert.equal(stopped(reopened.manager).length, 0, "no SDK stop record was written");
  assert.equal((await reopened.wrapper.send(resume(snap))).resumed, false);
  assert.equal(reopened.faux.state.callCount, 0);
});

test("an in-memory session never offers a switch candidate or writes Stop metadata", { timeout: 12000 }, async (t) => {
  const live = await setup(t, SessionManager.inMemory(agentDir));
  assert.equal(await live.runTool("start"), null);
  const stop = live.wrapper.send({ type: "abort" });
  live.release();
  assert.equal(await stop, null);
  assert.deepEqual(stopped(live.manager), []);
});
