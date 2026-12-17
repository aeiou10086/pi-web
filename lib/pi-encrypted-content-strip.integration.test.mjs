// Run from staging: node --test lib/pi-encrypted-content-strip.integration.test.mjs
// Real installed Pi SDK against a loopback OpenAI Responses fixture that first
// rejects replayed reasoning ciphertext (invalid_encrypted_content) and then
// accepts the same turn once the ciphertext is dropped. No real model is called.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { Agent as HttpAgent, fetch as localFetch } from "undici";

const PROVIDER = "encrypted-strip-fixture";
const MODEL = "responses-fixture";
const ANSWER = "OK";

function sendSuccess(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let sequence = 0;
  const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
  const response = { id: "resp_fixture", object: "response", created_at: 1, model: MODEL, status: "in_progress", output: [] };
  const part = { type: "output_text", text: ANSWER, annotations: [] };
  const item = { id: "msg_fixture", type: "message", role: "assistant", status: "completed", content: [part] };
  const position = { output_index: 0, item_id: item.id, content_index: 0 };
  send("response.created", { response });
  send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
  send("response.content_part.added", { ...position, part: { ...part, text: "" } });
  send("response.output_text.delta", { ...position, delta: ANSWER });
  send("response.output_text.done", { ...position, text: ANSWER });
  send("response.content_part.done", { ...position, part });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", {
    response: {
      ...response,
      status: "completed",
      output: [item],
      usage: {
        input_tokens: 12,
        output_tokens: 6,
        total_tokens: 18,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });
  res.end();
}

test("replays the turn without reasoning ciphertext after invalid_encrypted_content", async (t) => {
  const bodies = [];
  const server = createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req) body += chunk;
      bodies.push(JSON.parse(body));
      if (bodies.length === 1) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "invalid_encrypted_content",
            message: "The encrypted content for item rs_fixture could not be verified.",
          },
        }));
        return;
      }
      sendSuccess(res);
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dispatcher = new HttpAgent();
  t.after(() => dispatcher.close());

  const { stream } = await import("../node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js");
  const reasoningItem = {
    type: "reasoning",
    id: "rs_fixture",
    summary: [{ type: "summary_text", text: "prior reasoning" }],
    encrypted_content: "opaque-ciphertext",
  };
  const model = {
    id: MODEL,
    name: "Fixture",
    provider: PROVIDER,
    api: "openai-responses",
    baseUrl: `${origin}/v1`,
    reasoning: true,
    input: ["text"],
    contextWindow: 100_000,
    maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tiers: [] },
  };
  const context = {
    systemPrompt: "Local protocol fixture.",
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() },
      {
        role: "assistant",
        provider: PROVIDER,
        model: MODEL,
        api: "openai-responses",
        content: [
          { type: "thinking", thinking: "prior", thinkingSignature: JSON.stringify(reasoningItem) },
          { type: "text", text: "hi", textSignature: JSON.stringify({ v: 1, id: "msg_pi_fixture" }) },
        ],
        stopReason: "stop",
        timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
      { role: "user", content: [{ type: "text", text: "say OK" }], timestamp: Date.now() },
    ],
  };

  const events = [];
  for await (const event of stream(model, context, {
    apiKey: "fixture-key",
    reasoning: "medium",
    maxRetries: 0,
    fetch: (url, init) => localFetch(url, { ...init, dispatcher }),
  })) {
    events.push(event);
  }

  const errors = events.filter((event) => event.type === "error");
  assert.deepEqual(errors, [], "the fallback request should recover instead of surfacing the 400");
  const done = events.find((event) => event.type === "done");
  assert.ok(done, "the stream should complete");
  assert.equal(done.message.content.filter((block) => block.type === "text").map((block) => block.text).join(""), ANSWER);

  assert.equal(bodies.length, 2, "one rejected attempt plus one stripped retry");
  const firstReasoning = bodies[0].input.find((item) => item.type === "reasoning");
  assert.equal(firstReasoning?.encrypted_content, "opaque-ciphertext");
  const retriedReasoning = bodies[1].input.find((item) => item.type === "reasoning");
  assert.ok(retriedReasoning, "the reasoning item itself is kept for tool-call pairing");
  assert.equal(retriedReasoning.id, "rs_fixture");
  assert.equal(retriedReasoning.encrypted_content, undefined, "ciphertext must not be replayed");
  assert.deepEqual(retriedReasoning.summary, reasoningItem.summary, "summaries stay so continuity is not lost entirely");
});
