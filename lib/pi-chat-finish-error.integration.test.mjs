// node --test lib/pi-chat-finish-error.integration.test.mjs
// Exercise the installed Chat Completions decoder and AgentSession; only fetch is fake.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const baseUrl = "https://finish-error.invalid/v1";
const provider = "finish-error-fixture";
const prompt = "Answer the fixture question.";
const answer = "Recovered.";
const partial = [{ reasoning_content: "Thinking aloud" }, { content: "Partial answer" }];
const call = (args) => ({ tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: args } }] });
const failure = { deltas: partial, finish_reason: "error" };
const success = { deltas: [{ content: answer }], finish_reason: "stop" };

function sse({ deltas, ...finish }) {
  const choices = [...deltas.map(delta => ({ delta, finish_reason: null })), { delta: {}, ...finish }];
  const frames = choices.map(choice => `data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", model: "fixture", created: 1, choices: [{ index: 0, ...choice }] })}\n\n`);
  return new Response(frames.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

async function run(t, script, enabled = true) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-chat-finish-"));
  const agentDir = join(cwd, "agent");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(agentDir);
  writeFileSync(join(cwd, "note.txt"), "Fixture tool result.");
  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const requests = [], events = [], unexpected = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== `${baseUrl}/chat/completions` || req.method !== "POST" || req.headers.get("authorization") !== "Bearer dummy-fixture-key") {
      unexpected.push(new URL(req.url).origin);
      throw new Error("Blocked unexpected fixture request");
    }
    requests.push(await req.json());
    // A surplus attempt terminates promptly, but is counted and fails the test.
    return sse(script[requests.length - 1] ?? success);
  });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl, api: "openai-completions", apiKey: "dummy-fixture-key",
    models: [{ id: "fixture", name: "Fixture", reasoning: true, input: ["text"], contextWindow: 32000, maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  const sdk = await import("@earendil-works/pi-coding-agent");
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const model = modelRuntime.getModel(provider, "fixture");
  assert.equal(model?.baseUrl, baseUrl);
  const { session } = await sdk.createAgentSession({
    model, modelRuntime, cwd, agentDir, sessionManager: sdk.SessionManager.inMemory(cwd), tools: ["read"],
    resourceLoader: {
      getExtensions: () => ({ extensions: [], errors: [], runtime: sdk.createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "Offline fixture", getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
    },
    settingsManager: sdk.SettingsManager.inMemory({
      cacheWarming: "off", compaction: { enabled: false }, enableInstallTelemetry: false, enableAnalytics: false,
      retry: { enabled, maxRetries: 100, baseDelayMs: 1, maxAgentDelayMs: 1, provider: { maxRetries: 0 } },
    }),
  });
  try {
    session.subscribe(event => events.push(structuredClone(event)));
    await session.prompt(prompt); // exactly one host submission, even on recovery
    assert.deepEqual(unexpected, []);
    assert.equal(requests.length, script.length, "number of Chat Completions requests");
    for (const body of requests) {
      assert.equal(body.stream, true);
      const users = body.messages.filter(m => m.role === "user");
      assert.deepEqual(users.map(({ content }) => typeof content === "string" ? content : content.map(b => b.text).join("")), [prompt]);
    }
    const ofType = type => events.filter(e => e.type === type);
    const ended = ofType("message_end").map(e => e.message);
    assert.equal(ended.filter(m => m.role === "user").length, 1);
    const updates = ofType("message_update").map(e => e.assistantMessageEvent);
    for (const [type, delta] of [["thinking_delta", "Thinking aloud"], ["text_delta", "Partial answer"]]) {
      assert.ok(updates.some(e => e.type === type && e.delta === delta), `missing ${type} from interrupted stream`);
    }
    return { requests, updates, ofType, text: session.getLastAssistantText(), stops: ended.filter(m => m.role === "assistant").map(m => m.stopReason) };
  } finally { session.dispose(); }
}

function assertRetry(f, recovered) {
  assert.deepEqual(f.ofType("auto_retry_start").map(e => [e.attempt, e.maxAttempts]), [[1, 1]]);
  assert.deepEqual(f.ofType("auto_retry_end").map(e => e.success), [recovered]);
  assert.deepEqual(f.requests.at(-1).messages, f.requests.at(-2).messages, "retry the interrupted turn, not its partial output or a fresh prompt");
}

test("exact finish_reason error recovers the same turn without repeating a completed tool", async t => {
  const tool = { deltas: [call('{"path":"note.txt"}')], finish_reason: "tool_calls" };
  const f = await run(t, [tool, failure, success]);
  assertRetry(f, true);
  assert.deepEqual(f.stops, ["toolUse", "error", "stop"]);
  assert.equal(f.text, answer);
  assert.deepEqual(f.ofType("tool_execution_end").map(e => [e.toolName, e.isError]), [["read", false]]);
  assert.deepEqual(f.requests.at(-1).messages.filter(m => m.role === "tool").map(m => m.tool_call_id), ["call_read"]);
});

test("persistent exact finish_reason error stops after two requests despite maxRetries=100", async t => {
  const f = await run(t, [failure, failure]);
  assertRetry(f, false);
  assert.deepEqual(f.stops, ["error", "error"]);
});

for (const [name, reply, enabled = true] of [
  ["retry disabled", failure, false],
  ["content_filter", { ...failure, finish_reason: "content_filter" }],
  ["partial tool call", { ...failure, deltas: [...partial, call('{"path":')] }],
  ["choice.error billing detail", { ...failure, error: { code: 402, message: "Insufficient credits" } }],
  ["distinct native_finish_reason", { ...failure, native_finish_reason: "content_filter" }],
]) {
  test(`${name}: no retry or tool execution`, async t => {
    const f = await run(t, [reply], enabled);
    assert.deepEqual(f.stops, ["error"]);
    assert.deepEqual(f.ofType("auto_retry_start"), []);
    assert.deepEqual(f.ofType("tool_execution_start"), []);
    if (reply.deltas.some(d => d.tool_calls)) assert.ok(f.updates.some(e => e.type === "toolcall_start"));
  });
}
