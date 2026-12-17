import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

function makeQueuedInner({ steering = [], followUps = [] } = {}) {
  const calls = [];
  const queue = { steering: [...steering], followUp: [...followUps] };
  const inner = {
    sessionId: "session-abort-queue",
    sessionFile: "",
    isBashRunning: false,
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: queue.steering.length + queue.followUp.length,
    extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {} },
    getContextUsage: () => null,
    getSteeringMessages: () => [...queue.steering],
    getFollowUpMessages: () => [...queue.followUp],
    clearQueue: () => {
      const drained = { steering: [...queue.steering], followUp: [...queue.followUp] };
      queue.steering = [];
      queue.followUp = [];
      calls.push("clearQueue");
      return drained;
    },
    abort: async () => {
      // The SDK drains whatever is still queued while unwinding the aborted run.
      calls.push({ abort: [...queue.steering] });
      queue.steering = [];
      queue.followUp = [];
    },
    followUp: async (text) => {
      calls.push({ followUp: text });
      queue.followUp.push(text);
    },
    prompt: async (text, options) => {
      calls.push({ prompt: text });
      options?.preflightResult?.(true);
    },
    dispose() {},
  };
  return { inner, calls };
}

test("stop runs queued steering messages as the next turn instead of swallowing them", async (t) => {
  const { inner, calls } = makeQueuedInner({ steering: ["STEER_MARKER do the thing"] });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());

  assert.deepEqual(await wrapper.send({ type: "abort" }), { historyActionsIdle: true });

  assert.deepEqual(calls, [
    "clearQueue",
    { abort: [] },
    { prompt: "STEER_MARKER do the thing" },
  ]);
});

test("history actions stay blocked during Stop and while the queued steer is running", async (t) => {
  let finishAbort;
  const aborting = new Promise((resolve) => { finishAbort = resolve; });
  let finishReplay;
  const replaying = new Promise((resolve) => { finishReplay = resolve; });
  const { inner, calls } = makeQueuedInner({ steering: ["queued"] });
  const wrapper = new AgentSessionWrapper(inner);
  inner.abort = () => aborting;
  inner.prompt = (_text, options) => {
    options.preflightResult(true);
    return replaying;
  };
  inner.navigateTree = async (id) => {
    calls.push({ navigate: id });
    return { cancelled: false };
  };
  t.after(() => { finishAbort(); finishReplay(); wrapper.destroy(); });

  const stopping = wrapper.send({ type: "abort" });
  try {
    assert.equal((await wrapper.send({ type: "get_state" })).historyActionsBusy, true);
    await assert.rejects(wrapper.send({ type: "navigate_tree", targetId: "original" }), /Cannot navigate/);
    await assert.rejects(wrapper.send({ type: "fork", entryId: "original" }), /Cannot fork/);
    assert.deepEqual(calls, ["clearQueue"]);
  } finally {
    finishAbort();
    assert.deepEqual(await stopping, { historyActionsIdle: false });
  }
  try {
    const state = await wrapper.send({ type: "get_state" });
    assert.equal(state.isStreaming, false);
    assert.equal(state.isPromptRunning, true);
    assert.equal(state.historyActionsBusy, true);
    await assert.rejects(wrapper.send({ type: "navigate_tree", targetId: "original" }), /Cannot navigate/);
  } finally {
    finishReplay();
  }
  assert.equal((await wrapper.send({ type: "get_state" })).historyActionsBusy, false);
  assert.deepEqual(await wrapper.send({ type: "navigate_tree", targetId: "original" }), { cancelled: false });
  assert.deepEqual(calls, ["clearQueue", { navigate: "original" }]);
});

test("stop clears the queue before aborting so nothing is drained into the dying run", async (t) => {
  const { inner, calls } = makeQueuedInner({ steering: ["a", "b"] });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());

  await wrapper.send({ type: "abort" });

  const abortCall = calls.find((call) => typeof call === "object" && "abort" in call);
  assert.deepEqual(abortCall.abort, [], "abort must see an already quiesced queue");
  assert.deepEqual(calls.at(-1), { prompt: "a\n\nb" });
  assert.equal(calls.filter((call) => typeof call === "object" && "prompt" in call).length, 1);
});

test("stop re-queues follow-ups behind the replayed steering prompt", async (t) => {
  const { inner, calls } = makeQueuedInner({ steering: ["now"], followUps: ["after"] });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());

  await wrapper.send({ type: "abort" });

  assert.deepEqual(calls, [
    "clearQueue",
    { abort: [] },
    { followUp: "after" },
    { prompt: "now" },
  ]);
});

test("stop with an empty queue keeps the plain abort behaviour", async (t) => {
  const { inner, calls } = makeQueuedInner();
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());

  await wrapper.send({ type: "abort" });

  assert.deepEqual(calls, [{ abort: [] }]);
});

test("a failed replay surfaces the queued text instead of dropping it", async (t) => {
  const { inner, calls } = makeQueuedInner({ steering: ["keep me"] });
  inner.prompt = async () => {
    throw new Error("preflight rejected");
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  await wrapper.send({ type: "abort" });

  assert.equal(calls.some((call) => typeof call === "object" && "prompt" in call), false);
  const failure = events.find((event) => event.type === "prompt_error");
  assert.ok(failure, "replay failure must be reported");
  assert.match(failure.errorMessage, /preflight rejected/);
  assert.match(failure.errorMessage, /keep me/);
});
