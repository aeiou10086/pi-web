import assert from "node:assert/strict";
import test from "node:test";
import { generateSummaryWithUsage } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/index.js";

const MESSAGES = [{ role: "user", content: "summarize me", timestamp: Date.now() }];

function fakeStreamFn() {
  const calls = [];
  const streamFn = (_model, _context, options) => {
    calls.push(options);
    return {
      result: async () => ({
        stopReason: "stop",
        content: [{ type: "text", text: "checkpoint" }],
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: {} },
      }),
    };
  };
  streamFn.calls = calls;
  return streamFn;
}

async function summarizeMaxTokens(model, thinkingLevel, reserveTokens = 16384) {
  const streamFn = fakeStreamFn();
  await generateSummaryWithUsage(
    MESSAGES, model, reserveTokens, "k", {}, undefined, undefined, undefined,
    thinkingLevel, streamFn, undefined, undefined, undefined, "sid",
  );
  return streamFn.calls[0].maxTokens;
}

test("reasoning models get room for their thinking budget in the summary ceiling", async () => {
  const model = { reasoning: true, maxTokens: 65535, id: "gpt-6.2-astra", provider: "glm-gateway" };
  // 0.8 * 16384 = 13107 summary budget + 16384 high-thinking = 29491.
  assert.equal(await summarizeMaxTokens(model, "high"), 29491);
  assert.equal(await summarizeMaxTokens(model, "medium"), 13107 + 8192);
  assert.equal(await summarizeMaxTokens(model, "low"), 13107 + 2048);
  // xhigh and max clamp to the high budget.
  assert.equal(await summarizeMaxTokens(model, "xhigh"), 29491);
  assert.equal(await summarizeMaxTokens(model, "max"), 29491);
});

test("the summary ceiling never exceeds the model output limit", async () => {
  const model = { reasoning: true, maxTokens: 16000, id: "small", provider: "x" };
  assert.equal(await summarizeMaxTokens(model, "high"), 16000);
});

test("non-reasoning models and off thinking keep the plain summary budget", async () => {
  assert.equal(await summarizeMaxTokens({ reasoning: false, maxTokens: 65535 }, "high"), 13107);
  assert.equal(await summarizeMaxTokens({ reasoning: true, maxTokens: 65535 }, "off"), 13107);
  assert.equal(await summarizeMaxTokens({ reasoning: true, maxTokens: 65535 }, undefined), 13107);
});

test("summarization never inherits the session's large retry budget", async () => {
  const { generateSummaryWithUsage } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/index.js");
  let calls = 0;
  const streamFn = () => {
    calls += 1;
    return { result: async () => ({ stopReason: "error", errorMessage: "503 service unavailable", content: [], usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: {} } }) };
  };
  const model = { reasoning: true, maxTokens: 65535 };
  await assert.rejects(
    generateSummaryWithUsage(
      MESSAGES, model, 16384, "k", {}, undefined, undefined, undefined, "high", streamFn, undefined,
      { enabled: true, maxRetries: 100, baseDelayMs: 1, maxAgentDelayMs: 1 }, undefined, "sid",
    ),
    /Summarization failed/,
  );
  assert.equal(calls, 3); // 1 initial + 2 capped retries, never 100.
});
