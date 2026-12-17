import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";

const agentCoreManifest = "@earendil-works/pi-agent-core/package.json";
const topLevel = createRequire(import.meta.url).resolve(agentCoreManifest);
const sdk = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve(agentCoreManifest);

const model = { api: "test", provider: "test", id: "test-model" };
const toolResultContent = [{ type: "text", text: "tool completed" }];

async function runToolTurn(runAgentLoop, controller, { finishFirstTurn, prepareNextTurn } = {}) {
  const events = [];
  const callsAfterAbort = [];
  const recordCall = (name) => {
    if (controller.signal.aborted) callsAfterAbort.push(name);
  };
  let requests = 0;
  const messages = await runAgentLoop(
    [{ role: "user", content: "Run the test tool", timestamp: 1 }],
    {
      messages: [],
      tools: [{
        name: "test_tool",
        label: "Test tool",
        description: "Return a fixed result",
        parameters: { type: "object", properties: {} },
        // With no natural continuation, action: continue goes through the follow-up poll.
        execute: async () => ({ content: toolResultContent, details: {}, terminate: true }),
      }],
    },
    {
      model,
      convertToLlm: (messages) => messages,
      getSteeringMessages: () => {
        recordCall("getSteeringMessages");
        return [];
      },
      getFollowUpMessages: () => {
        recordCall("getFollowUpMessages");
        return [];
      },
      prepareNextTurn: () => {
        recordCall("prepareNextTurn");
        return prepareNextTurn?.();
      },
      finishTurn: ({ toolResults }, signal) => {
        if (toolResults.length === 0) return { action: "end" };
        assert.equal(signal, controller.signal);
        assert.equal(signal.aborted, false);
        assert.deepEqual(events.filter((event) =>
          event.type === "message_end" && event.message.role === "toolResult"
        ).map((event) => event.message), toolResults, "the tool result was emitted before finishTurn");
        finishFirstTurn?.();
        return { action: "continue" };
      },
    },
    (event) => { events.push(event); },
    controller.signal,
    () => {
      recordCall("provider");
      const first = requests++ === 0;
      // A second request on the unpatched loop ends locally, without any provider or credentials.
      const reason = first ? "toolUse" : "stop";
      const stream = new AssistantMessageEventStream();
      stream.push({
        type: "done",
        reason,
        message: {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: first ? [{ type: "toolCall", id: "call-1", name: "test_tool", arguments: {} }] : [],
          stopReason: reason,
          timestamp: 2,
          usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      });
      return stream;
    },
  );
  return { events, messages, callsAfterAbort, requests };
}

function assertStoppedAfterToolTurn({ events, messages, callsAfterAbort, requests }) {
  const agentEnds = events.filter((event) => event.type === "agent_end");
  assert.equal(agentEnds.length, 1);
  assert.deepEqual(agentEnds[0].messages, messages);
  const results = messages.filter((message) => message.role === "toolResult");
  assert.equal(results.length, 1);
  assert.equal(results[0].toolCallId, "call-1");
  assert.equal(results[0].isError, false);
  assert.deepEqual(results[0].content, toolResultContent);
  assert.deepEqual(events.find((event) => event.type === "turn_end")?.toolResults, results);

  assert.deepEqual(callsAfterAbort, [], "no scheduling hooks or provider calls after abort");
  assert.equal(requests, 1);
  assert.deepEqual(events.map((event) => event.type).filter((type) =>
    type === "turn_start" || type === "turn_end" || type === "agent_end"
  ), ["turn_start", "turn_end", "agent_end"]);
}

const copies = [["top-level", topLevel]];
if (sdk !== topLevel) copies.push(["Pi SDK nested", sdk]);

for (const [name, manifest] of copies) {
  const { runAgentLoop } = await import(new URL("./dist/agent-loop.js", pathToFileURL(manifest)));

  test(`${name}: abort in finishTurn takes precedence over continue`, async () => {
    const controller = new AbortController();
    const result = await runToolTurn(runAgentLoop, controller, {
      finishFirstTurn: () => controller.abort(),
    });
    assertStoppedAfterToolTurn(result);
  });

  test(`${name}: abort during prepareNextTurn prevents the next provider request`, async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const run = runToolTurn(runAgentLoop, controller, {
      prepareNextTurn: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    await Promise.race([entered.promise, run.then(() => assert.fail("prepareNextTurn was not reached"))]);
    controller.abort();
    resume.resolve();
    assertStoppedAfterToolTurn(await run);
  });
}
