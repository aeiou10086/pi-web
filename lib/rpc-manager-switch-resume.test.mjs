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
    sessionManager: { getBranch: () => branch }, extensionRunner: {},
    prompt(message, options) {
      calls.push(message);
      branch.push(user("u2"));
      options.preflightResult(true);
      return finish.promise;
    },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => { finish.resolve(); wrapper.destroy(); });
  return { wrapper, inner, branch, calls };
}

test("restart continuation matches only the latest incomplete user turn", () => {
  assert.equal(getInterruptedTurnUserEntryId([user("u1"), assistant("toolUse"), assistant("aborted")]), "u1");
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
