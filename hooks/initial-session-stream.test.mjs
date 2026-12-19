import assert from "node:assert/strict";
import test from "node:test";
import { deferred, jiti, refusal, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

const { getSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");
const { getDraft, clearDraft } = await jiti.import("@/lib/draft-store");

const { fetchInitialSession, takeInitialSession } = await jiti.import("@/lib/initial-session");
const connected = { type: "connected", sessionId: "s1", isStreaming: false };
const history = (text) => sessionRead("s1", {
  info: { id: "s1", cwd: "/project" },
  snapshotRevision: text,
  context: { messages: [{ role: "user", content: text }], entryIds: [text] },
});
const texts = (env) => env.hook.result.messages.map(({ content }) => content);
const reads = (env) => env.requests.filter(({ url }) => url.startsWith("/api/sessions/s1?")).length;
const states = (env) => env.requests.filter(({ url }) => url === "/api/sessions/s1/state").length;

// Drive the real no-Web-Locks budget path: the proxy exists at mount but the
// first EventSource cannot exist until this visible tab gains focus.
async function background(t) {
  const saved = { window: globalThis.window, document: globalThis.document };
  const locks = Object.getOwnPropertyDescriptor(navigator, "locks");
  let focused = false;
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused });
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  let env;
  t.after(async () => {
    await env?.teardown();
    clearDraft("s1");
    Object.assign(globalThis, saved);
    if (locks) Object.defineProperty(navigator, "locks", locks);
    else delete navigator.locks;
  });
  env = await renderSession(t, { connect: false, server: { read: () => history("v1") } });
  assert.deepEqual(texts(env), ["v1"]);
  assert.equal(env.sources.length, 0);
  const focus = async () => {
    focused = true;
    window.dispatchEvent(new Event("focus"));
    await env.step();
    assert.equal(env.open().length, 1);
  };
  return { ...env, focus };
}

test("a whole turn missed waiting for the first SSE slot is visible at the first handshake", async (t) => {
  const env = await background(t);
  await env.tick(1000);
  env.rerender({ sessionRunning: true });
  await env.tick(3000);
  env.server.read = () => history("v2");
  env.rerender({ sessionRunning: false });
  await env.tick(2000);
  assert.equal(env.sources.length, 0);
  await env.focus();
  assert.equal(reads(env), 1, "wait for connected, not just focus or a running poll");
  await env.emit(connected);
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(states(env), 2);
  await env.focus();
  await env.tick(31_000);
  assert.equal(reads(env), 2);
  assert.deepEqual(env.commands(), []);

  env.open()[0].onerror(new Event("error"));
  await env.tick(1100);
  env.server.read = () => history("v3");
  await env.emit(connected);
  assert.deepEqual(texts(env), ["v3"]);
  assert.equal(reads(env), 3, "a real reconnect still catches up just once");
});

test("focus before the first handshake catches a turn too short for a running poll", async (t) => {
  const env = await background(t);
  env.server.read = () => history("v2");
  await env.focus();
  await env.emit(connected);
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(reads(env), 2);
});

test("a running poll during startup invalidates even an outstanding mount read, not later live polls", async (t) => {
  const old = deferred();
  const env = await renderSession(t, { connect: false, server: { read: () => old.promise } });
  env.rerender({ sessionRunning: true });
  env.rerender({ sessionRunning: false });
  env.server.read = () => history("v2");
  await env.emit(connected);
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(env.hook.result.loading, false);
  old.resolve(history("v1"));
  await env.step();
  env.rerender({ sessionRunning: true });
  env.rerender({ sessionRunning: false });
  await env.step();
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(reads(env), 2);
});

test("retry before the first handshake catches up without a focus event or a poll", async (t) => {
  const state = deferred();
  const env = await renderSession(t, { connect: false, server: { read: () => history("v1"), state: () => state.promise } });
  env.open()[0].onerror(new Event("error"));
  await env.tick(1100);
  env.server.read = () => history("v2");
  env.server.state = () => ({ running: false, state: { systemPrompt: "current" } });
  await env.emit(connected);
  state.resolve({ running: true, state: { isStreaming: true, systemPrompt: "old" } });
  await env.step();
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(env.hook.result.systemPrompt, "current");
  assert.equal(env.hook.result.agentRunning, false);
  assert.equal(reads(env), 2);
});

test("a delayed first-handshake read cannot overwrite a send that started after it", async (t) => {
  const env = await background(t);
  const catchUp = deferred();
  env.server.read = () => catchUp.promise;
  await env.focus();
  await env.emit(connected);
  assert.equal(reads(env), 2);
  await env.hook.result.handleSend("local");
  catchUp.resolve(history("v2"));
  await env.step();
  assert.deepEqual(texts(env), ["v1", "local"]);
  assert.equal(env.hook.result.agentRunning, true);
  assert.deepEqual(env.commands().map(({ type }) => type), ["prompt"]);
});

test("a remote turn's live message wins over the outstanding first-handshake snapshot", async (t) => {
  const env = await background(t);
  const catchUp = deferred();
  env.server.read = () => catchUp.promise;
  await env.focus();
  await env.emit(connected);
  assert.equal(reads(env), 2);
  const live = { role: "user", content: "remote" };
  await env.emit({ type: "agent_start" }, { type: "message_end", message: live });
  assert.deepEqual(texts(env), ["v1", "remote"]);
  catchUp.resolve(history("v2"));
  await env.step();
  assert.deepEqual(texts(env), ["v1", "remote"]);
  assert.equal(env.hook.result.agentRunning, true);
  assert.equal(states(env), 1, "the stale history must not launch a state read");
  env.server.read = () => sessionRead("s1", {
    context: { messages: [...history("v2").context.messages, live], entryIds: ["v2", "remote"] },
  });
  await env.emit({ type: "agent_end" }, { type: "agent_settled" });
  assert.deepEqual(texts(env), ["v2", "remote"]);
});

test("explicit rejection after the first handshake restores the draft and takes the deferred read once", async (t) => {
  const env = await background(t);
  const ack = deferred();
  env.server.commands.prompt = () => ack.promise;
  env.server.read = () => history("v2");
  const sending = env.hook.result.handleSend("local");
  await env.focus();
  await env.emit(connected);
  assert.equal(reads(env), 1);
  ack.resolve(refusal("refused", 409, { code: "prompt_rejected", accepted: false }));
  await sending;
  await env.step();
  assert.equal(getDraft("s1").value, "local");
  assert.equal(env.hook.result.agentRunning, false);
  assert.deepEqual(texts(env), ["v2"]);
  await env.focus();
  await env.tick(31_000);
  assert.equal(reads(env), 2);
  assert.equal(states(env), 2);
  assert.deepEqual(env.commands().map(({ type }) => type), ["prompt"]);
});

test("an unknown first send waits for normal settlement, never replays or takes the rejection shortcut", async (t) => {
  const env = await background(t);
  env.server.commands.prompt = () => refusal("proxy", 503);
  env.server.read = () => history("v2");
  const sending = env.hook.result.handleSend("local");
  await env.focus();
  await env.emit(connected);
  await sending;
  assert.deepEqual(texts(env), ["v1", "local"]);
  assert.equal(reads(env), 1);
  assert.equal(getDraft("s1"), null);
  await env.tick(2000);
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(getDraft("s1").value, "local");
  assert.equal(reads(env), 2);
  assert.equal(states(env), 1);
  assert.deepEqual(env.commands().map(({ type }) => type), ["prompt"]);
});

test("a failed first-handshake read keeps the chat visible and a real reconnect can still recover", async (t) => {
  const env = await background(t);
  env.server.read = () => refusal("temporarily unavailable", 503);
  await env.focus();
  await env.emit(connected);
  assert.equal(reads(env), 2);
  assert.equal(env.hook.result.error, null);
  assert.equal(env.hook.result.loading, false);
  assert.deepEqual(texts(env), ["v1"]);
  env.open()[0].onerror(new Event("error"));
  await env.tick(1100);
  env.server.read = () => history("v2");
  await env.emit(connected);
  assert.deepEqual(texts(env), ["v2"]);
  assert.equal(reads(env), 3);
});

test("a first-handshake read landing after unmount cannot update the cache or start a state read", async (t) => {
  const env = await background(t);
  const late = deferred();
  env.server.read = () => late.promise;
  await env.focus();
  await env.emit(connected);
  env.unmount();
  late.resolve(history("v2"));
  await env.step();
  assert.equal(getSessionViewSnapshot("s1").revision, "v1");
  assert.equal(states(env), 1);
  assert.equal(env.open().length, 0);
});

test("a normal first handshake uses the transferred detail without a second history request", async (t) => {
  const saved = globalThis.fetch;
  let session;
  try {
    globalThis.fetch = async () => Response.json(history("early"));
    session = await fetchInitialSession("s1", new AbortController().signal);
  } finally {
    globalThis.fetch = saved;
  }
  const env = await renderSession(t, { session });
  assert.deepEqual(texts(env), ["early"]);
  assert.equal(takeInitialSession(session), undefined);
  window.dispatchEvent(new Event("focus"));
  await env.tick(31_000);
  assert.equal(reads(env), 0);
  assert.equal(states(env), 1);
});

test("a local send waiting for the first slot keeps its bubble and Stop still waits for ACK", async (t) => {
  const env = await background(t);
  const ack = deferred();
  env.server.commands.prompt = () => ack.promise;
  env.server.read = () => history("v2");
  const sending = env.hook.result.handleSend("local");
  await env.focus();
  await env.emit(connected);
  assert.deepEqual(texts(env).slice(-1), ["local"]);
  const stopping = env.hook.result.handleAbort();
  await env.step();
  assert.deepEqual(env.commands().map(({ type }) => type), ["prompt"]);
  ack.resolve(null);
  await Promise.all([sending, stopping]);
  assert.deepEqual(env.commands().map(({ type }) => type), ["prompt", "abort"]);
});
