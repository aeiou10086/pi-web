import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
const DEADLINE = 8 * 60_000;
function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let emit;
  const calls = [];
  const inner = {
    sessionId: "retry-fixture", sessionManager: SessionManager.inMemory(process.cwd()),
    isStreaming: true, isRetrying: true, pendingMessageCount: 0, agent: { state: {} }, extensionRunner: {},
    subscribe(cb) { emit = cb; return () => {}; },
    getSteeringMessages: () => [], getFollowUpMessages: () => [], getContextUsage: () => null,
    async abort() { calls.push("abort"); inner.isRetrying = inner.isStreaming = false; },
    clearQueue: () => ({ steering: [], followUp: [] }),
    async prompt(message, options) { calls.push(message); options.preflightResult("started"); },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(() => wrapper.destroy());
  const retry = (attempt = 1, delayMs = 500) => emit({ type: "auto_retry_start", attempt, maxAttempts: 4, delayMs });
  return { wrapper, inner, calls, emit, retry, tick: ms => t.mock.timers.tick(ms) };
}

test("only the current stalled backoff is cancelled; status reads never extend the watchdog", async t => {
  const { wrapper, retry, calls, tick } = fixture(t);
  retry();
  tick(3000);
  retry(2);
  tick(DEADLINE - 1);
  assert.deepEqual((await wrapper.send({ type: "get_state" })).autoRetry, { attempt: 2, maxAttempts: 4, elapsedMs: DEADLINE - 1 });
  assert.deepEqual(calls, []);
  tick(1);
  assert.deepEqual(calls, ["abort"]);
  assert.equal((await wrapper.send({ type: "get_state" })).autoRetry, null);
  tick(DEADLINE);
  assert.deepEqual(calls, ["abort"]);
});

test("never cut short a configured long delay or a slow model response after the delay", t => {
  const { inner, retry, tick, calls } = fixture(t);
  retry(1, DEADLINE + 10_000);
  tick(DEADLINE + 1000);
  assert.deepEqual(calls, []);
  inner.isRetrying = false;
  tick(40_000);
  assert.deepEqual(calls, []);
});

for (const end of ["agent_start", "agent_settled", "auto_retry_end", "destroy"]) {
  test(`watchdog drops ownership on ${end}`, t => {
    const { wrapper, emit, retry, tick, calls } = fixture(t);
    retry();
    if (end === "destroy") wrapper.destroy();
    else emit({ type: end });
    tick(DEADLINE + 100);
    assert.deepEqual(calls, []);
  });
}

test("a new attempt must not be interrupted by a prompt still waiting for admission", async t => {
  const { wrapper, retry, calls } = fixture(t);
  retry();
  const sending = wrapper.send({ type: "prompt", message: "too late" });
  retry(2);
  await assert.rejects(sending, /Retry changed/);
  assert.deepEqual(calls, []);
});

test("Stop racing replacement of a backoff rejects the replacement without executing it", async t => {
  const { wrapper, inner, retry, calls } = fixture(t);
  retry();
  const inAbort = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = inner.abort;
  inner.abort = async () => { inAbort.resolve(); await release.promise; await original(); };
  const sending = wrapper.send({ type: "prompt", message: "must not run" });
  await inAbort.promise;
  const waiting = wrapper.send({ type: "prompt", message: "must not follow the cancelled replacement" });
  const stopping = wrapper.send({ type: "abort" });
  release.resolve();
  await assert.rejects(sending, /stopped or changed/);
  await assert.rejects(waiting, /stopped before prompt admission/);
  await stopping;
  assert.ok(calls.every(c => c === "abort"));
});

test("a watchdog cannot orphan queued input; after recall it can end the stalled sleep", t => {
  const { inner, retry, tick, calls } = fixture(t);
  retry();
  inner.pendingMessageCount = 1;
  tick(DEADLINE);
  assert.deepEqual(calls, []);
  inner.pendingMessageCount = 0;
  tick(30_000);
  assert.deepEqual(calls, ["abort"]);
});


test("preflight withdrawal is scoped to the exact MCP preparation, even when a late Stop arrives", async t => {
  const gate = Promise.withResolvers();
  const manager = SessionManager.inMemory(process.cwd());
  const inner = {
    sessionId: manager.getSessionId(), sessionManager: manager, agent: { state: {} }, extensionRunner: {},
    getSteeringMessages: () => [], getFollowUpMessages: () => [], getContextUsage: () => null,
    async abort() { assert.fail("a preflight withdrawal is not an agent abort"); },
    async prompt() { assert.fail("a withdrawn prompt cannot reach the model"); },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner, { mcpHost: {
    prepareForPrompt(signal) {
      gate.resolve();
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    }, dispose() {},
  } });
  t.after(() => wrapper.destroy());
  const requestId = "a".repeat(32);
  const rejected = assert.rejects(wrapper.send({ type: "prompt", message: "hello", requestId }), /not sent/);
  await gate.promise;
  assert.equal((await wrapper.send({ type: "get_state" })).mcpWaitId, requestId);
  await assert.rejects(wrapper.send({ type: "abort_mcp_wait", requestId: "b".repeat(32) }), /wait changed/);
  await wrapper.send({ type: "abort_mcp_wait", requestId });
  await rejected;
  assert.equal((await wrapper.send({ type: "get_state" })).mcpWaitId, undefined);
  await assert.rejects(wrapper.send({ type: "abort_mcp_wait", requestId }), /wait changed/);
  assert.equal(wrapper.isRunning(), false);
});
