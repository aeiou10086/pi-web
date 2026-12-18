import assert from "node:assert/strict";
import test from "node:test";
import { deferred, jiti, json, refusal, renderSession } from "./__fixtures__/agent-session-harness.mjs";

// Drive the actual hook callbacks, SSE parser, draft store and HTTP client. No
// real session, wrapper, model, clock or network participates.
const { clearDraft, getDraft, setDraft } = await jiti.import("@/lib/draft-store");
const image = { data: "AQID", mimeType: "image/png" };
const connected = { type: "connected", sessionId: "s1", isStreaming: false };
const started = { type: "agent_start" };
const ended = { type: "agent_end" }; // The wire carries no willRetry flag.
const retry = { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10_000 };
const settled = { type: "agent_settled" };
const done = { type: "prompt_done" };
const live = { running: true, state: { isStreaming: true, isPromptRunning: true } };

async function setup(t, options) {
  const env = await renderSession(t, options);
  t.after(() => {
    for (const key of ["s1", "new:draft", "parked-new:/project"]) clearDraft(key);
  });
  const posts = () => env.commands().filter(({ type }) => ["prompt", "abort", "abort_bash"].includes(type))
    .map(({ type, message }) => message ?? type);
  const ack = deferred();
  env.server.commands.prompt = ({ streamingBehavior }) => streamingBehavior ? null : ack.promise;
  return { ...env, posts, ack };
}

for (const [name, events] of [
  ["retry backoff", [started, ended, retry]],
  ["an injected SDK run after prompt_done", [started, done]],
]) {
  test(`${name}: inserts still require the original ACK, and Stop waits for the insert ACK`, async (t) => {
    const env = await setup(t);
    const sending = env.hook.result.handleSend("/cmd");
    await env.step();
    await env.emit(...events);
    assert.equal(env.hook.result.agentRunning, true);
    const insertAck = deferred();
    env.server.commands.prompt = () => insertAck.promise;
    const insert = env.hook.result.handleSteer("interrupt");
    await env.step();
    assert.deepEqual(env.posts(), ["/cmd"]);
    env.ack.resolve(null);
    await sending;
    assert.deepEqual(env.posts(), ["/cmd", "interrupt"]);
    const stop = env.hook.result.handleAbort();
    await env.hook.result.handleAbort();
    await env.step();
    assert.deepEqual(env.posts(), ["/cmd", "interrupt"]);
    insertAck.resolve(null);
    await Promise.all([insert, stop]);
    assert.deepEqual(env.posts(), ["/cmd", "interrupt", "abort"]);
    assert.equal(getDraft("s1"), null);
  });
}

test("Stop during backoff is not repeated or reopened by a racing retry start", async (t) => {
  const env = await setup(t);
  env.ack.resolve(null);
  await env.hook.result.handleSend("original");
  await env.emit(started, ended, retry);
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["original", "abort"]);
  await env.emit(started);
  await env.hook.result.handleAbort();
  await env.hook.result.handleFollowUp("later");
  assert.deepEqual(env.posts(), ["original", "abort"]);
  assert.equal(getDraft("s1").value, "later");
});

test("retry starts cannot pass a missing original ACK, even after reconnect", async (t) => {
  const env = await setup(t);
  const sending = env.hook.result.handleSend("original");
  await env.step();
  await env.emit(started, ended, retry);
  const waiting = env.hook.result.handleSteer("waiting");
  await env.emit(started);
  env.ack.resolve(json({}));
  await Promise.all([sending, waiting]);
  await env.emit(ended, retry, { ...connected, isStreaming: true }, started);
  await env.hook.result.handleFollowUp("new");
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["original", "abort"]);
  assert.equal(getDraft("s1").value, "new\n\nwaiting");
});

test("a retry start cannot release Stop while an insert ACK is outstanding", async (t) => {
  const env = await setup(t);
  env.ack.resolve(null);
  await env.hook.result.handleSend("first");
  await env.emit(started);
  const insertAck = deferred();
  env.server.commands.prompt = () => insertAck.promise;
  const insert = env.hook.result.handleFollowUp("second");
  const stop = env.hook.result.handleAbort();
  await env.emit(ended, retry, started);
  assert.deepEqual(env.posts(), ["first", "second"]);
  insertAck.resolve(null);
  await Promise.all([insert, stop]);
  assert.deepEqual(env.posts(), ["first", "second", "abort"]);
  assert.equal(getDraft("s1"), null);
});

test("an old Stop cannot wake on a late ACK in the gap after agent_end or on an independent start", async (t) => {
  const env = await setup(t);
  const sending = env.hook.result.handleSend("first");
  await env.step();
  const stop = env.hook.result.handleAbort();
  // The first start was lost. Even the next start without a settle is not
  // evidence for targeting Stop unless a retry was announced.
  await env.emit(ended);
  env.ack.resolve(null);
  await sending;
  await env.step();
  assert.deepEqual(env.posts(), ["first"]);
  await env.emit(started);
  await stop;
  assert.deepEqual(env.posts(), ["first"]);
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["first", "abort"]);
});

test("reconnect preserves an already posted Stop and restores its acknowledged queue once", async (t) => {
  const env = await setup(t);
  env.ack.resolve(null);
  await env.hook.result.handleSend("first");
  await env.emit(started);
  const reply = deferred();
  env.server.commands.abort = () => reply.promise;
  const stop = env.hook.result.handleAbort();
  await env.emit({ type: "queue_update", steering: [], followUp: [] }, ended);
  env.open().at(-1).onerror(new Event("error"));
  await env.tick(1100);
  env.server.state = () => live;
  await env.emit({ ...connected, isStreaming: true });
  await env.hook.result.handleAbort();
  reply.resolve({ steering: ["recalled"], images: [image] });
  await stop;
  assert.deepEqual(env.posts(), ["first", "abort"]);
  assert.deepEqual(getDraft("s1"), { value: "recalled", images: [image] });
  assert.deepEqual(env.notices(), []);
});

test("a retry start beating the reconnect snapshot cannot bypass a delayed original ACK", async (t) => {
  const env = await setup(t);
  const sending = env.hook.result.handleSend("first");
  await env.step();
  await env.emit(started, ended);
  env.open().at(-1).onerror(new Event("error"));
  await env.tick(1100);
  const state = deferred();
  env.server.state = () => state.promise;
  await env.emit({ ...connected, isStreaming: true }, started);
  const insert = env.hook.result.handleSteer("second");
  state.resolve({ running: true, state: { isStreaming: true, autoRetry: { attempt: 1, maxAttempts: 3, elapsedMs: 500 } } });
  await env.step();
  assert.equal(env.hook.result.retryInfo, null);
  assert.deepEqual(env.posts(), ["first"]);
  env.ack.resolve(null);
  await Promise.all([sending, insert]);
  assert.deepEqual(env.posts(), ["first", "second"]);
});

test("a reconnect before the original ACK or first start cannot target Stop at another run", async (t) => {
  const env = await setup(t);
  const sending = env.hook.result.handleSend("first");
  await env.step();
  const stop = env.hook.result.handleAbort();
  const oldProbe = deferred();
  env.server.status = () => oldProbe.promise;
  await env.tick(250);
  env.open().at(-1).onerror(new Event("error"));
  await env.tick(1100);
  env.server.status = env.server.state = () => live;
  await env.emit({ ...connected, isStreaming: true });
  oldProbe.resolve(live);
  env.ack.resolve(null);
  await Promise.all([stop, sending]);
  await env.step();
  assert.deepEqual(env.posts(), ["first"]);
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["first", "abort"]);
});

test("a reconnect snapshot is not authority to deliver the old Stop", async (t) => {
  const env = await setup(t);
  const sending = env.hook.result.handleSend("first");
  await env.step();
  const stop = env.hook.result.handleAbort();
  await env.emit(ended);
  env.open().at(-1).onerror(new Event("error"));
  await env.tick(1100);
  env.server.state = () => ({ running: true, state: {
    isStreaming: true, autoRetry: { attempt: 1, maxAttempts: 3, elapsedMs: 50 },
  } });
  await env.emit({ ...connected, isStreaming: true });
  env.ack.resolve(null);
  await Promise.all([stop, sending]);
  assert.deepEqual(env.posts(), ["first"]);
  assert.equal(env.hook.result.retryInfo.attempt, 1);
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["first", "abort"]);
});

test("a lost insert ACK during backoff cannot be bypassed by another retry", async (t) => {
  const env = await setup(t);
  env.ack.resolve(null);
  await env.hook.result.handleSend("first");
  await env.emit(started, ended, retry);
  env.server.commands.prompt = () => json({});
  await env.hook.result.handleSteer("unknown");
  await env.emit(started, ended, { ...retry, attempt: 2 });
  await env.hook.result.handleFollowUp("later");
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["first", "unknown", "abort"]);
  assert.equal(getDraft("s1").value, "later\n\nunknown");
});

test("a settled retry cannot carry Stop past an insert's late ACK into a new SDK run", async (t) => {
  const env = await setup(t);
  env.ack.resolve(null);
  await env.hook.result.handleSend("first");
  await env.emit(started, ended, retry);
  const reply = deferred();
  env.server.commands.prompt = () => reply.promise;
  const insert = env.hook.result.handleSteer("second");
  const stop = env.hook.result.handleAbort();
  await env.emit(settled, done, started);
  reply.resolve(null);
  await Promise.all([insert, stop]);
  assert.deepEqual(env.posts(), ["first", "second"]);
  await env.hook.result.handleAbort();
  assert.deepEqual(env.posts(), ["first", "second", "abort"]);
});

test("Stop before connected cancels locally, restoring text and images ahead of the newer draft", async (t) => {
  const env = await setup(t, { connect: false });
  const h = env.hook.result;
  const sending = h.handleSend("first", [image]);
  const a = h.handleSteer("second");
  const b = h.handleFollowUp("third");
  setDraft("s1", { value: "later", images: [] });
  await h.handleAbort();
  await env.emit(connected);
  await Promise.all([sending, a, b]);
  assert.deepEqual(env.posts(), []);
  assert.deepEqual(getDraft("s1"), { value: "first\n\nsecond\n\nthird\n\nlater", images: [image] });
  assert.equal(env.hook.result.agentRunning, false);
  assert.deepEqual(env.hook.result.messages, []);
});

test("Stop before a fresh composer even has an id prevents late dispatch", async (t) => {
  const env = await setup(t, { session: null });
  const h = env.hook.result;
  const sending = h.handleSend("first");
  const insert = h.handleSteer("second");
  await h.handleAbort();
  await Promise.all([sending, insert]);
  assert.deepEqual(env.posts(), []);
  assert.equal(getDraft("new:draft").value, "first\n\nsecond");
});

test("fresh composer: even an SSE start cannot release inserts before success; each waits for the last ACK", async (t) => {
  const env = await setup(t, { session: null });
  const firstInsert = deferred();
  env.server.commands.prompt = ({ streamingBehavior: mode }) => !mode ? env.ack.promise : mode === "steer" ? firstInsert.promise : null;
  const h = env.hook.result;
  const sending = h.handleSend("one");
  const a = h.handleSteer("two", [image]);
  const b = h.handlePromptWithStreamingBehavior("/three", "followUp");
  await env.step();
  assert.deepEqual(env.posts(), []);
  await env.emit(connected);
  await env.emit(started);
  assert.deepEqual(env.posts(), ["one"]);
  env.ack.resolve(null);
  await sending;
  assert.deepEqual(env.posts(), ["one", "two"]);
  env.rerender({ session: { id: "s1", cwd: "/project" }, newSessionCwd: null });
  firstInsert.resolve(null);
  await Promise.all([a, b]);
  assert.deepEqual(env.posts(), ["one", "two", "/three"]);
  const inserts = env.commands().filter((c) => c.streamingBehavior);
  assert.deepEqual(inserts.map((c) => c.streamingBehavior), ["steer", "followUp"]);
  assert.deepEqual(inserts[0].images, [{ type: "image", ...image }]);
});

test("online/periodic idle before HTTP admission cannot finish a connecting or uploading prompt", async (t) => {
  const env = await setup(t, { connect: false });
  const sending = env.hook.result.handleSend("first");
  await env.step();
  window.dispatchEvent(new Event("online"));
  await env.step();
  await env.emit(connected);
  await env.tick(16_000);
  assert.equal(env.hook.result.agentRunning, true);
  env.ack.resolve({ queued: true });
  await sending;
  await env.step();
  assert.deepEqual(env.hook.result.messages, [], "compaction's queued ACK drops the optimistic bubble");
});

for (const evidence of ["HTTP", "SSE", "status"]) {
  test(`in-flight Stop waits for ${evidence}, coalesces clicks and withdraws unsent inserts`, async (t) => {
    const env = await setup(t);
    const h = env.hook.result;
    const sending = h.handleSend("first");
    await env.step();
    const insert = h.handleFollowUp("second");
    const stopping = h.handleAbort();
    await h.handleAbort();
    assert.deepEqual(env.posts(), ["first"]);
    if (evidence === "HTTP") env.ack.resolve(null);
    if (evidence === "SSE") await env.emit(started);
    if (evidence === "status") {
      env.server.status = () => live;
      await env.tick(250);
    }
    await stopping;
    env.ack.resolve(null);
    await Promise.all([sending, insert]);
    assert.deepEqual(env.posts(), ["first", "abort"]);
    assert.equal(getDraft("s1").value, "second");
  });
}

test("an agent_start between the original and insert ACKs cannot release Stop early", async (t) => {
  const env = await setup(t);
  const h = env.hook.result;
  env.ack.resolve(null);
  await h.handleSend("first");
  const reply = deferred();
  env.server.commands.prompt = () => reply.promise;
  const insert = h.handleSteer("second");
  const stopping = h.handleAbort();
  await env.emit(started);
  assert.deepEqual(env.posts(), ["first", "second"]);
  reply.resolve(null);
  await Promise.all([stopping, insert]);
  assert.deepEqual(env.posts(), ["first", "second", "abort"]);
});

test("a resumed turn also serializes inserts; Stop waits for the active one, then restores the server queue", async (t) => {
  const env = await setup(t);
  await env.emit(started);
  const h = env.hook.result;
  const reply = deferred();
  env.server.commands.prompt = () => env.ack.promise;
  env.server.commands.abort = () => reply.promise;
  const first = h.handleSteer("one");
  const next = h.handleFollowUp("two");
  const stopping = h.handleAbort();
  await env.step();
  assert.deepEqual(env.posts(), ["one"]);
  env.ack.resolve(null);
  await env.step();
  assert.deepEqual(env.posts(), ["one", "abort"]);
  await env.emit({ type: "agent_end" }, { type: "agent_settled", aborted: true });
  reply.resolve({ steering: ["one"], images: [image] });
  await Promise.all([first, next, stopping]);
  assert.deepEqual(getDraft("s1"), { value: "one\n\ntwo", images: [image] });
});

for (const [label, response, draft] of [
  ["rejected", refusal("no", 409, { code: "prompt_rejected", accepted: false }), "first\n\nsecond"],
  ["ambiguous", json({}), "second"],
]) {
  test(`${label} original never releases or replays the pending insert`, async (t) => {
    const env = await setup(t);
    const h = env.hook.result;
    const sending = h.handleSend("first");
    const next = h.handleSteer("second");
    env.ack.resolve(response);
    await Promise.all([sending, next]);
    assert.equal(getDraft("s1").value, draft);
    await env.emit(started, done);
    await env.tick(5_000);
    assert.deepEqual(env.posts(), ["first"]);
  });
}

test("a truncated insert ACK never drains later messages or triggers a replay", async (t) => {
  const env = await setup(t);
  await env.emit(started);
  env.server.commands.prompt = () => new Response('{"success":tr');
  const h = env.hook.result;
  await Promise.all([h.handleSteer("first"), h.handleFollowUp("second")]);
  await env.step();
  assert.deepEqual(env.notices(), [{ type: "warning", message: "chat.sendUnconfirmed" }]);
  assert.equal(getDraft("s1").value, "first\n\nsecond", "draft only, as in #1432");
  await env.tick(15_000);
  assert.deepEqual(env.posts(), ["first"]);
});

test("preflight is not streaming; Stop expires even with a hung status read and a late ACK", async (t) => {
  const env = await setup(t);
  env.server.status = () => ({ running: true, state: { isStreaming: false, isPromptRunning: true } });
  const h = env.hook.result;
  const sending = h.handleSend("first");
  await env.step();
  const stopping = h.handleAbort();
  await env.tick(250);
  const status = deferred();
  env.server.status = () => status.promise;
  await env.tick(250);
  await env.tick(4_500);
  await stopping;
  assert.match(env.notices()[0].message, /Stop not confirmed/);
  status.resolve(live);
  env.ack.resolve(null);
  await sending;
  await env.emit(started);
  assert.deepEqual(env.posts(), ["first"]);
});

test("an uncorrelated MCP wait is not an ACK or proof that Stop targets this request", async (t) => {
  const env = await setup(t);
  env.server.status = () => ({ running: true, state: { isStreaming: false, isPromptRunning: true, mcpWaitId: "other" } });
  const send = env.hook.result.handleSend("first");
  await env.step();
  const stop = env.hook.result.handleAbort();
  await env.tick(250);
  await env.tick(4750);
  await stop;
  env.ack.resolve(null);
  await send;
  await env.emit(started);
  assert.deepEqual(env.posts(), ["first"]);
  assert.match(env.notices()[0].message, /Stop not confirmed/);
});

test("an expired Stop cancels the underlying queued POST, not just its waiter", async (t) => {
  const env = await setup(t);
  await env.emit(started);
  const fetch = globalThis.fetch;
  let requestSignal;
  let attempts = 0;
  globalThis.fetch = (url, init) => {
    if (init?.body && JSON.parse(init.body).type === "abort") {
      attempts++;
      requestSignal = init.signal;
      return new Promise((_, reject) => requestSignal.addEventListener("abort", () => reject(requestSignal.reason)));
    }
    return fetch(url, init);
  };
  const stopping = env.hook.result.handleAbort();
  await env.tick(5_000);
  await stopping;
  assert.ok(requestSignal.aborted);
  assert.equal(attempts, 1);
  assert.match(env.notices()[0].message, /Stop not confirmed/);
});

test("an actual Stop with no success ACK neither recalls text nor retries", async (t) => {
  const env = await setup(t);
  await env.emit(started, { type: "queue_update", steering: ["queued"], followUp: [] });
  env.server.commands.abort = () => json({ data: { steering: ["not confirmed"], images: [image] } });
  await env.hook.result.handleAbort();
  await env.tick(500);
  assert.deepEqual(env.posts(), ["abort"]);
  assert.equal(getDraft("s1"), null);
  assert.deepEqual(env.hook.result.queuedMessages.steering, ["queued"]);
  assert.match(env.notices()[0].message, /acknowledgement missing/);
});

test("a confirmed Stop settles without terminal SSE, suppressing duplicate Stop and completion sound", async (t) => {
  const ended = [];
  const env = await setup(t, { props: { onAgentEnd: (info) => ended.push(info) } });
  await env.emit(started);
  await env.hook.result.handleAbort();
  await env.hook.result.handleAbort();
  await env.tick(1_000);
  assert.deepEqual(env.posts(), ["abort"]);
  assert.equal(env.hook.result.agentRunning, false);
  assert.deepEqual(ended, [{ aborted: true }]);
});

test("a new SDK turn cancels a previous queued Stop and ignores its stale reply", async (t) => {
  const env = await setup(t);
  await env.emit(started);
  const fetch = globalThis.fetch;
  const reply = deferred();
  let requestSignal;
  globalThis.fetch = (url, init) => {
    if (init?.body && JSON.parse(init.body).type === "abort") {
      requestSignal = init.signal;
      return reply.promise;
    }
    return fetch(url, init);
  };
  const stopping = env.hook.result.handleAbort();
  await env.emit({ type: "agent_end" }, { type: "agent_settled" }, started);
  assert.ok(requestSignal.aborted);
  reply.resolve(json({ success: true, data: { steering: ["stale"], images: [image] } }));
  await stopping;
  await env.step();
  assert.equal(env.hook.result.agentRunning, true);
  assert.equal(getDraft("s1"), null);
  assert.deepEqual(env.notices(), []);
});

test("the next run cannot be aborted by the previous prompt's late admission", async (t) => {
  const env = await setup(t);
  const h = env.hook.result;
  const first = h.handleSend("first");
  await env.step();
  const stop = h.handleAbort();
  await env.emit(done);
  await stop;
  env.server.commands.prompt = () => null;
  await env.hook.result.handleSend("next");
  await env.emit(started);
  env.ack.resolve(null);
  await first;
  await env.tick(500);
  assert.deepEqual(env.posts(), ["first", "next"]);
  assert.equal(env.hook.result.agentRunning, true);
});

test("switching an existing session during handshake restores the unsent batch, with no late POST", async (t) => {
  const env = await setup(t, { connect: false });
  const h = env.hook.result;
  const sending = h.handleSend("first");
  const next = h.handleFollowUp("second");
  env.unmount();
  await Promise.all([sending, next]);
  assert.deepEqual(env.posts(), []);
  assert.equal(getDraft("s1").value, "first\n\nsecond");
});


test("pre-ACK Stop withdraws only its own MCP wait, not a run or an unrelated queue", async (t) => {
  const env = await setup(t);
  const send = env.hook.result.handleSend("waiting");
  await env.step();
  const { requestId } = env.commands().find(c => c.type === "prompt");
  assert.match(requestId, /^[0-9a-f]{32}$/);
  env.server.status = () => ({ running: true, state: { isStreaming: false, isPromptRunning: true, mcpWaitId: requestId } });
  const stop = env.hook.result.handleAbort();
  await env.tick(260);
  await stop;
  assert.deepEqual(env.commands().filter(c => c.type.startsWith("abort")), [{ sid: "s1", type: "abort_mcp_wait", requestId }]);
  env.ack.resolve(refusal("stopped before dispatch", 409, { code: "prompt_rejected", accepted: false }));
  await send;
  assert.equal(getDraft("s1").value, "waiting");
});
