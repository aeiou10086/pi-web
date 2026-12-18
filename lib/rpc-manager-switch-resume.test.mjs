import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper, getInterruptedTurnUserEntryId } = await jiti.import("./rpc-manager.ts");
const user = (id) => ({ type: "message", id, message: { role: "user" } });
const assistant = (stopReason) => ({ type: "message", message: { role: "assistant", stopReason } });
const continueTurn = (resumeAfterSwitchFrom) => ({ type: "prompt", message: "继续", resumeAfterSwitchFrom });

function fixture(t) {
  const branch = [user("u1"), assistant("toolUse"), { type: "message", message: { role: "toolResult" } }];
  const calls = [];
  const finish = Promise.withResolvers();
  const inner = {
    sessionId: "resume-fixture", sessionFile: new URL(import.meta.url).pathname,
    isStreaming: false, isBashRunning: false, isCompacting: false, pendingMessageCount: 0,
    sessionManager: { getBranch: () => branch, getCwd: () => process.cwd() }, extensionRunner: {}, agent: { state: {} },
    prompt(message, options) {
      calls.push(message);
      branch.push(user("u2"));
      options.preflightResult("started");
      return finish.promise;
    },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => { finish.resolve(); wrapper.destroy(); });
  return { wrapper, inner, branch, calls };
}

test("restart continuation matches only the latest incomplete user turn", () => {
  assert.equal(getInterruptedTurnUserEntryId([user("u1"), assistant("toolUse"), assistant("aborted")]), null);
  assert.equal(getInterruptedTurnUserEntryId([user("u1"), assistant("error")]), null);
  assert.equal(getInterruptedTurnUserEntryId([user("u1"), assistant("stop")]), null);
  assert.equal(getInterruptedTurnUserEntryId([user("u1"), assistant("length")]), null);
  assert.equal(getInterruptedTurnUserEntryId([user("u1"), assistant("stop"), user("u2")]), "u2");
  assert.equal(getInterruptedTurnUserEntryId([]), null);
});

test("guarded restart excludes busy or changed sessions and cannot submit twice", async (t) => {
  const { wrapper, inner, calls, branch } = fixture(t);
  inner.isCompacting = true;
  assert.equal((await wrapper.send(continueTurn("u1"))).resumed, false);
  inner.isCompacting = false;
  branch.push(assistant("stop"));
  assert.equal((await wrapper.send(continueTurn("u1"))).resumed, false);
  assert.deepEqual(calls, []);

  branch.pop();
  await wrapper.send(continueTurn("u1"));
  assert.equal((await wrapper.send(continueTurn("u1"))).resumed, false);
  assert.equal((await wrapper.send(continueTurn("u2"))).resumed, false, "newly running prompt must not be interrupted");
  assert.deepEqual(calls, ["继续"]);
});

test("snapshot excludes idle wrappers, compaction and queued messages", async (t) => {
  const { wrapper, inner } = fixture(t);
  assert.equal(wrapper.switchResumeCandidate(), null);
  await wrapper.send({ type: "prompt", message: "original" });
  inner.isStreaming = true;
  assert.deepEqual(wrapper.switchResumeCandidate(), { id: "resume-fixture", userEntryId: "u2" });
  inner.isCompacting = true;
  assert.equal(wrapper.switchResumeCandidate(), null);
  inner.isCompacting = false;
  inner.pendingMessageCount = 1;
  assert.equal(wrapper.switchResumeCandidate(), null);
});

test("a retry, blocking dialog or different intent is never auto-resumed", async (t) => {
  const { wrapper, inner, calls } = fixture(t);
  inner.isRetrying = true;
  assert.equal((await wrapper.send(continueTurn("u1"))).resumed, false);
  inner.isRetrying = false;
  assert.equal((await wrapper.send({ ...continueTurn("u1"), message: "different" })).resumed, false);
  assert.deepEqual(calls, []);
  await wrapper.send({ type: "prompt", message: "original" });
  inner.isStreaming = true;
  wrapper.ui.pendingUiRequests.set("question", { type: "extension_ui_request", method: "confirm" });
  assert.equal(wrapper.switchResumeCandidate(), null);
  wrapper.ui.pendingUiRequests.clear();
  inner.isRetrying = true;
  assert.equal(wrapper.switchResumeCandidate(), null);
});

test("only the switch poll includes candidates; a racing manual send takes precedence", async (t) => {
  const { GET } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../app/api/agent/running/route.ts");
  const { wrapper, inner, calls } = fixture(t);
  const registry = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  t.after(() => { globalThis.__piSessions = registry; });
  const poll = async (suffix = "") => (await GET(new Request(`http://localhost/api/agent/running${suffix}`))).json();
  assert.equal("switchResumeCandidates" in await poll(), false);
  const [result] = await Promise.all([
    wrapper.send(continueTurn("u1")), wrapper.send({ type: "prompt", message: "manual" }),
  ]);
  assert.equal(result.resumed, false);
  assert.deepEqual(calls, ["manual"]);
  inner.isStreaming = true;
  const status = await poll("?forSwitch=1");
  assert.deepEqual(status.switchResumeCandidates, [{ id: inner.sessionId, userEntryId: "u2" }]);
  assert.deepEqual(status.runningSessionIds, [inner.sessionId]);
});

test("Stop after a switch snapshot and a compaction refusal cannot enqueue a continuation", async (t) => {
  const { wrapper, inner, branch, calls } = fixture(t);
  branch.push(assistant("aborted"));
  assert.equal((await wrapper.send(continueTurn("u1"))).resumed, false);
  branch.pop();
  inner.prompt = async () => {
    inner.isCompacting = true;
    throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
  };
  await assert.rejects(wrapper.send(continueTurn("u1")), /compaction/);
  assert.equal(wrapper.parkedDuringCompaction.length, 0);
  assert.equal(wrapper.pendingPromptCount, 0);
  assert.deepEqual(calls, []);
});
