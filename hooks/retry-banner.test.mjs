import assert from "node:assert/strict";
import test from "node:test";
import { deferred, renderSession } from "./__fixtures__/agent-session-harness.mjs";

const connected = { type: "connected", sessionId: "s1", isStreaming: true };
const waiting = { attempt: 1, maxAttempts: 3, elapsedMs: 1500 };
const snapshot = (autoRetry) => ({ running: true, state: { isStreaming: true, isPromptRunning: true, autoRetry } });
const liveRetry = { type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 2000, errorMessage: "busy" };

async function reconnect(env) {
  env.open().at(-1).onerror(new Event("error"));
  await env.tick(1100);
  await env.emit(connected);
}

test("a refresh and reconnect restore only the waiting attempt; null clears a missed end", async (t) => {
  const env = await renderSession(t, { server: { state: () => snapshot(waiting) } });
  const banner = () => env.hook.result.retryInfo;
  assert.deepEqual(banner(), { attempt: 1, maxAttempts: 3 });
  await env.emit({ type: "agent_start" });
  assert.equal(banner(), null);
  await reconnect(env);
  assert.deepEqual(banner(), { attempt: 1, maxAttempts: 3 });
  env.server.state = () => snapshot(null);
  await reconnect(env);
  assert.equal(banner(), null);
  assert.equal(env.hook.result.agentRunning, true);
});

test("a late mount snapshot cannot overwrite live retry details or restore a finished wait", async (t) => {
  for (const event of [liveRetry, { type: "agent_start" }, { type: "auto_retry_end" }]) {
    const state = deferred();
    const env = await renderSession(t, { server: { state: () => state.promise } });
    await env.emit({ type: "agent_start" }, event);
    state.resolve(snapshot(waiting));
    await env.step();
    assert.deepEqual(env.hook.result.retryInfo, event === liveRetry
      ? { attempt: 2, maxAttempts: 3, errorMessage: "busy" } : null);
    await env.teardown();
  }
});

test("a pre-disconnect idle poll cannot finish a restored retry", async (t) => {
  const env = await renderSession(t);
  await env.emit({ type: "agent_start" });
  const old = deferred();
  env.server.status = () => old.promise;
  window.dispatchEvent(new Event("online"));
  await env.step();
  env.server.status = env.server.state = () => snapshot(waiting);
  await reconnect(env);
  old.resolve({ running: false });
  await env.step();
  assert.equal(env.hook.result.agentRunning, true);
  assert.equal(env.hook.result.retryInfo.attempt, 1);
});

test("a delayed mount cannot restore an older attempt over a newer reconnect snapshot", async (t) => {
  const first = deferred();
  const env = await renderSession(t, { server: { state: () => first.promise } });
  env.server.state = () => snapshot({ ...waiting, attempt: 2 });
  await reconnect(env);
  assert.equal(env.hook.result.retryInfo.attempt, 2);
  first.resolve(snapshot(waiting));
  await env.step();
  assert.equal(env.hook.result.retryInfo.attempt, 2);
});

test("an old snapshot cannot bring a retry into a new prompt", async (t) => {
  const first = deferred();
  const env = await renderSession(t, { server: { state: () => first.promise } });
  await env.hook.result.handleSend("new");
  first.resolve(snapshot(waiting));
  await env.step();
  assert.equal(env.hook.result.retryInfo, null);
  await env.emit({ type: "prompt_done" });
  assert.equal(env.hook.result.agentRunning, false);
});

test("a reconnect snapshot cannot erase a retry arriving while history loads", async (t) => {
  const env = await renderSession(t);
  const history = deferred();
  const original = env.server.read;
  env.server.read = () => history.promise;
  env.server.state = () => snapshot(null);
  await reconnect(env);
  await env.emit(liveRetry);
  history.resolve(original("s1"));
  await env.step();
  assert.deepEqual(env.hook.result.retryInfo, { attempt: 2, maxAttempts: 3, errorMessage: "busy" });
});

test("a snapshot for the same attempt keeps live errors, and autoRetry null leaves summarizer retries alone", async (t) => {
  const env = await renderSession(t);
  await env.emit({ type: "agent_start" }, liveRetry);
  env.server.state = () => snapshot({ ...waiting, attempt: 2 });
  await reconnect(env);
  assert.equal(env.hook.result.retryInfo.errorMessage, "busy");
  await env.emit({ ...liveRetry, type: "summarization_retry_scheduled" });
  env.server.state = () => snapshot(null);
  await reconnect(env);
  assert.equal(env.hook.result.retryInfo.errorMessage, "busy");
});

// The retry banner (the hook's retryInfo) through one run that fails, waits and
// retries, and through a compaction whose summarizer call does: the events come
// down the session's stream while a run is under way.
async function running(t) {
  const session = await renderSession(t, { connect: false });
  await session.emit({ type: "connected", sessionId: "s1", isStreaming: true });
  assert.equal(session.hook.result.agentRunning, true);
  return { emit: session.emit, banner: () => session.hook.result.retryInfo };
}

test("the retry banner shows while a retry waits and goes once the retried run starts", async (t) => {
  const { emit, banner } = await running(t);
  await emit({ type: "agent_end", willRetry: true });
  await emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "overloaded" });
  assert.deepEqual({ ...banner() }, { attempt: 1, maxAttempts: 3, errorMessage: "overloaded" });
  // pi emits the successful auto_retry_end only after the retry's first complete reply.
  await emit({ type: "agent_start" });
  assert.equal(banner(), null);
  await emit({ type: "auto_retry_end", success: true, attempt: 1 });
  assert.equal(banner(), null);
});

test("a summarizer's retry wait shows in the banner until its next attempt starts or the retries finish", async (t) => {
  const { emit, banner } = await running(t);
  await emit({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "503 overloaded" });
  assert.deepEqual({ ...banner() }, { attempt: 1, maxAttempts: 3, errorMessage: "503 overloaded" });
  await emit({ type: "summarization_retry_attempt_start", reason: "manual", source: "compaction" });
  assert.equal(banner(), null);
  await emit({ type: "summarization_retry_scheduled", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "503 overloaded" });
  assert.equal(banner()?.attempt, 2);
  await emit({ type: "summarization_retry_finished" });
  assert.equal(banner(), null);
});

test("the compaction's end clears a summarizer's banner when the stream missed its retry finishing", async (t) => {
  const { emit, banner } = await running(t);
  await emit({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "503 overloaded" });
  // The stream was down for summarization_retry_attempt_start and _finished.
  await emit({ type: "compaction_end", reason: "manual", result: { summary: "the summary" } });
  assert.equal(banner(), null);
});
