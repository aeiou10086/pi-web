import assert from "node:assert/strict";
import test from "node:test";
import { deferred, jiti, json, refusal, renderSession } from "./__fixtures__/agent-session-harness.mjs";

// Drive the actual hook callbacks, SSE parser, draft store and HTTP client. No
// real session, wrapper, model, clock or network participates.
const { clearDraft, getDraft, setDraft } = await jiti.import("@/lib/draft-store");
const image = { data: "AQID", mimeType: "image/png" };
const connected = { type: "connected", sessionId: "s1", isStreaming: false };
const started = { type: "agent_start" };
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
