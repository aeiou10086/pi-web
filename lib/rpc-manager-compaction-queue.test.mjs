import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

// Minimal SDK double: prompt() rejects during compaction exactly like
// AgentSession ("Cannot submit a prompt while compaction is in progress").
function makeCompactingInner({ commands = [] } = {}) {
  const calls = [];
  const queue = { steering: [], followUp: [] };
  let listener = null;
  const inner = {
    sessionId: "session-compaction-queue",
    sessionFile: "",
    isBashRunning: false,
    isStreaming: false,
    isCompacting: true,
    get pendingMessageCount() { return queue.steering.length + queue.followUp.length; },
    extensionRunner: { getRegisteredCommands: () => commands.map((name) => ({ invocationName: name, sourceInfo: {} })) },
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {} },
    getContextUsage: () => null,
    getSteeringMessages: () => [...queue.steering],
    getFollowUpMessages: () => [...queue.followUp],
    clearQueue: () => {
      const drained = { steering: [...queue.steering], followUp: [...queue.followUp] };
      queue.steering = [];
      queue.followUp = [];
      return drained;
    },
    subscribe(fn) { listener = fn; return () => { listener = null; }; },
    steer: async (text) => { calls.push({ steer: text }); queue.steering.push(text); },
    followUp: async (text) => { calls.push({ followUp: text }); queue.followUp.push(text); },
    prompt: async (text, options) => {
      if (inner.isCompacting && !text.startsWith("/")) {
        throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
      }
      calls.push({ prompt: text, streamingBehavior: options?.streamingBehavior });
      options?.preflightResult?.(true);
    },
    abort: async () => {},
    dispose() {},
  };
  const fire = (event) => listener?.(event);
  return { inner, calls, fire };
}

function setup(t, options) {
  const fixture = makeCompactingInner(options);
  const wrapper = new AgentSessionWrapper(fixture.inner);
  wrapper.start();
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  t.after(() => wrapper.destroy());
  return { ...fixture, wrapper, events };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

test("a prompt sent while compacting is queued instead of failing, then starts a turn when compaction ends", async (t) => {
  const { inner, calls, fire, wrapper, events } = setup(t);

  const result = await wrapper.send({ type: "prompt", message: "after compaction please" });
  assert.deepEqual(result, { queued: "compaction" });
  assert.deepEqual(calls, [], "the SDK is not asked to prompt during compaction");
  assert.deepEqual(events.at(-1), { type: "queue_update", steering: [], followUp: ["after compaction please"] });
  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(state.queuedMessages, { steering: [], followUp: ["after compaction please"] });
  assert.equal(state.pendingMessageCount, 1);
  assert.equal(wrapper.isRunning(), true, "a waiting prompt keeps the session from idling out");

  inner.isCompacting = false;
  fire({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
  await settle();

  assert.deepEqual(calls, [{ prompt: "after compaction please", streamingBehavior: undefined }]);
  assert.deepEqual(events.at(-1), { type: "queue_update", steering: [], followUp: [] });
});

test("several queued messages: the first starts the turn, the rest keep their steer/follow-up order", async (t) => {
  const { inner, calls, fire, wrapper } = setup(t);
  await wrapper.send({ type: "prompt", message: "first" });
  await wrapper.send({ type: "prompt", message: "steer this", streamingBehavior: "steer" });
  await wrapper.send({ type: "prompt", message: "later", streamingBehavior: "followUp" });

  inner.isCompacting = false;
  fire({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
  await settle();

  assert.deepEqual(calls, [{ prompt: "first", streamingBehavior: undefined }, { steer: "steer this" }, { followUp: "later" }]);
});

test("an aborted compaction still sends the queued message", async (t) => {
  const { inner, calls, fire, wrapper } = setup(t);
  await wrapper.send({ type: "prompt", message: "keep going" });
  inner.isCompacting = false;
  fire({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
  await settle();
  assert.deepEqual(calls, [{ prompt: "keep going", streamingBehavior: undefined }]);
});

test("auto-compaction that will retry the run: queued messages join the run's queue", async (t) => {
  const { inner, calls, fire, wrapper } = setup(t);
  await wrapper.send({ type: "prompt", message: "plain" });
  await wrapper.send({ type: "prompt", message: "steer", streamingBehavior: "steer" });
  inner.isCompacting = false;
  fire({ type: "auto_compaction_end", reason: "overflow", aborted: false, willRetry: true });
  await settle();
  assert.deepEqual(calls, [{ followUp: "plain" }, { steer: "steer" }]);
});

test("flush waits until the SDK has actually left compaction", async (t) => {
  const { inner, calls, fire, wrapper } = setup(t);
  await wrapper.send({ type: "prompt", message: "wait for me" });
  fire({ type: "auto_compaction_end", reason: "threshold", aborted: false, willRetry: false });
  await settle();
  assert.deepEqual(calls, [], "still compacting: nothing sent yet");
  inner.isCompacting = false;
  await settle();
  assert.deepEqual(calls, [{ prompt: "wait for me", streamingBehavior: undefined }]);
});

test("extension commands still run immediately during compaction", async (t) => {
  const { calls, wrapper } = setup(t, { commands: ["status"] });
  await wrapper.send({ type: "prompt", message: "/status now" });
  assert.deepEqual(calls, [{ prompt: "/status now", streamingBehavior: undefined }]);
});

test("a failed send puts the message back in the queue and reports the error", async (t) => {
  const { inner, fire, wrapper, events } = setup(t);
  await wrapper.send({ type: "prompt", message: "do not lose me" });
  inner.isCompacting = false;
  inner.prompt = async () => { throw new Error("No API key"); };
  fire({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
  await settle();
  const error = events.find((event) => event.type === "prompt_error");
  assert.match(error.errorMessage, /Failed to send queued message: No API key/);
  assert.deepEqual(events.at(-1), { type: "queue_update", steering: [], followUp: ["do not lose me"] });
  assert.deepEqual((await wrapper.send({ type: "get_state" })).queuedMessages.followUp, ["do not lose me"]);
});

test("clearing the queue also clears messages waiting for compaction", async (t) => {
  const { inner, calls, fire, wrapper } = setup(t);
  await wrapper.send({ type: "prompt", message: "cancel me" });
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, { steering: [], followUp: ["cancel me"] });
  inner.isCompacting = false;
  fire({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
  await settle();
  assert.deepEqual(calls, []);
});

test("the SDK's own queue updates keep showing messages waiting for compaction", async (t) => {
  const { fire, wrapper, events } = setup(t);
  await wrapper.send({ type: "prompt", message: "waiting" });
  fire({ type: "queue_update", steering: [], followUp: [] });
  assert.deepEqual(events.at(-1), { type: "queue_update", steering: [], followUp: ["waiting"] });
});
