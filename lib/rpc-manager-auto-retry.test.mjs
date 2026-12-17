import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

// Minimal SDK double: a run that is "streaming" only because pi is sleeping
// between auto-retry attempts. No provider request is in flight, exactly like the
// wedged production session where isStreaming stayed true for hours.
function makeRetryingInner() {
  const calls = [];
  let listener = () => {};
  const inner = {
    sessionId: "session-auto-retry",
    sessionFile: "",
    isBashRunning: false,
    isStreaming: true,
    isCompacting: false,
    autoRetryEnabled: true,
    autoCompactionEnabled: true,
    pendingMessageCount: 0,
    model: { id: "claude-opus-5-5", provider: "new-provider" },
    extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: { thinkingLevel: "high" } },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    subscribe: (callback) => {
      listener = callback;
      return () => {
        listener = () => {};
      };
    },
    abort: async () => {
      calls.push("abort");
      inner.isStreaming = false;
    },
    prompt: async (text, options) => {
      calls.push({ prompt: text });
      calls.push({ streamingBehavior: options?.streamingBehavior ?? null });
      options?.preflightResult?.(true);
    },
    dispose() {},
  };
  return {
    inner,
    calls,
    emit: (event) => listener(event),
  };
}

test("a prompt preempts an auto-retry streak instead of queueing behind it", async (t) => {
  const { inner, calls, emit } = makeRetryingInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(() => wrapper.destroy());

  emit({ type: "auto_retry_start", attempt: 3, maxAttempts: 100, delayMs: 120_000 });

  const during = await wrapper.send({ type: "get_state" });
  assert.equal(during.autoRetry?.attempt, 3);
  assert.equal(during.autoRetry?.maxAttempts, 100);

  await wrapper.send({ type: "prompt", message: "PREEMPT_MARKER 继续" });

  assert.deepEqual(calls, ["abort", { prompt: "PREEMPT_MARKER 继续" }, { streamingBehavior: null }]);

  const after = await wrapper.send({ type: "get_state" });
  assert.equal(after.autoRetry, null, "the streak state must be cleared once preempted");
});

test("a steer submitted during auto-retry keeps the queueing behaviour", async (t) => {
  const { inner, calls, emit } = makeRetryingInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(() => wrapper.destroy());

  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 100, delayMs: 5_000 });
  await wrapper.send({ type: "prompt", message: "STEER_MARKER", streamingBehavior: "steer" });

  assert.deepEqual(calls, [{ prompt: "STEER_MARKER" }, { streamingBehavior: "steer" }]);
  const after = await wrapper.send({ type: "get_state" });
  assert.equal(after.autoRetry?.attempt, 1, "steering must not cancel the retry streak");
});

test("agent_settled and auto_retry_end both clear the retry state", async (t) => {
  const { inner, emit } = makeRetryingInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(() => wrapper.destroy());

  emit({ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 10_000 });
  assert.notEqual((await wrapper.send({ type: "get_state" })).autoRetry, null);

  emit({ type: "auto_retry_end", success: false, attempt: 2 });
  assert.equal((await wrapper.send({ type: "get_state" })).autoRetry, null);

  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 5, delayMs: 5_000 });
  assert.notEqual((await wrapper.send({ type: "get_state" })).autoRetry, null);

  emit({ type: "agent_settled" });
  assert.equal((await wrapper.send({ type: "get_state" })).autoRetry, null);
});
