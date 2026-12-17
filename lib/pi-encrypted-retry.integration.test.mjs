// Run from staging: node --test lib/pi-encrypted-retry.integration.test.mjs
// Real installed Pi SDK + OpenAI Responses HTTP/SSE, NOT a real model or Codex OAuth.
// No SDK/classifier monkeypatches. Only this fixture's loopback endpoint is reachable
// through fetch; a dedicated Undici dispatcher bypasses inherited proxy settings.
// Every file (including auth, model config and session JSONL) stays in staging/tmp.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Agent as HttpAgent, fetch as localFetch } from "undici";

const TMP = fileURLToPath(new URL("../tmp/", import.meta.url));
const PROVIDER = "pi-encrypted-retry-local-fixture";
const MODEL = "responses-fixture";
const KEY = "dummy-local-fixture-key";
const PROMPT = "只发送一次：保留这条用户输入。\nfixture prompt: encrypted retry";
const ANSWER = "本机 Responses 流恢复成功。";
const DELAY_MS = 10;
const OPTIONS = { timeout: 30_000, concurrency: false };
const ENCRYPTED_ERRORS = [
  {
    name: "invalid_encrypted_content code without the diagnostic phrase",
    status: 400,
    error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "Local fixture rejected the payload." },
    diagnostic: "invalid_encrypted_content",
  },
  {
    name: "exact encrypted content could not be verified diagnostic without the code",
    status: 400,
    error: { type: "invalid_request_error", message: "The encrypted content could not be verified." },
    diagnostic: "encrypted content could not be verified",
  },
];

function text(message) {
  return typeof message.content === "string"
    ? message.content
    : message.content.filter((block) => block.type === "text" || block.type === "input_text").map((block) => block.text).join("");
}

function assertOnePrompt(messages) {
  assert.deepEqual(messages.filter((message) => message.role === "user").map(text), [PROMPT], "the original user prompt is neither duplicated nor lost");
}

function projectedMessages(projection, entryId) {
  const entry = projection.entries.find((entry) => entry.sourceEntry.id === entryId);
  assert.ok(entry, "projection retains raw entry provenance");
  return entry.messages;
}

function emptyResources(sdk) {
  const runtime = sdk.createExtensionRuntime();
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "Local protocol fixture. No tools or external resources.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function sendResponsesStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let sequence = 0;
  const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
  const response = { id: "resp_local_fixture", object: "response", created_at: 1, model: MODEL, status: "in_progress", output: [] };
  const part = { type: "output_text", text: ANSWER, annotations: [] };
  const item = { id: "msg_local_fixture", type: "message", role: "assistant", status: "completed", content: [part] };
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
      ...response, status: "completed", output: [item],
      usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    },
  });
  res.end();
}

async function setup(t, failure, retryEnabled = true) {
  mkdirSync(TMP, { recursive: true });
  const root = mkdtempSync(join(TMP, "pi-encrypted-retry-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  const sessionDir = join(agentDir, "sessions");
  const dispatcher = new HttpAgent();
  const requests = [];
  const events = [];
  const timeline = [];
  const blocked = [];
  const serverErrors = [];
  let session;
  let manager;
  let unsubscribe;
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" };
  const savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);

  const server = createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({
        method: req.method, url: req.url, authorization: req.headers.authorization,
        body: JSON.parse(body),
        entries: structuredClone(manager.getEntries()),
        diskEntries: requests.length > 0
          ? readFileSync(manager.getSessionFile(), "utf8").trim().split("\n").slice(1).map((line) => JSON.parse(line))
          : undefined,
        projection: structuredClone(manager.buildSessionProjection()),
      });
      timeline.push("http_request");
      if (req.method !== "POST" || req.url !== "/v1/responses") throw new Error("Unexpected fixture route");
      if (requests.length === 1) {
        res.writeHead(failure.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: failure.error }));
      } else {
        sendResponsesStream(res);
      }
    })().catch((error) => {
      serverErrors.push(error);
      res.destroy();
    });
  });
  const onAbort = () => {
    server.closeAllConnections();
    void session?.abort().catch(() => {});
  };
  t.signal.addEventListener("abort", onAbort, { once: true });
  t.after(async () => {
    try {
      server.closeAllConnections();
      try {
        await session?.abort();
      } finally {
        unsubscribe?.();
        session?.dispose();
      }
    } finally {
      try {
        try {
          if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        } finally {
          await dispatcher.destroy();
        }
      } finally {
        t.signal.removeEventListener("abort", onAbort);
        rmSync(root, { recursive: true, force: true });
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
    assert.deepEqual(blocked, [], "no non-fixture fetch was attempted");
    assert.deepEqual(serverErrors, [], "the mock server did not fail");
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Installed before importing Pi: deny catalog, telemetry and any other URL.
  // redirect:error prevents an allowed request from redirecting outside loopback.
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== origin || url.pathname !== "/v1/responses" || url.search || url.username || url.password) {
      blocked.push(`${url.origin}${url.pathname}`);
      throw new Error("Non-fixture HTTP destination blocked");
    }
    return localFetch(input, { ...init, dispatcher, redirect: "error" });
  });

  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), "{}\n");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { [PROVIDER]: {
    api: "openai-responses", baseUrl: `${origin}/v1`, apiKey: KEY,
    models: [{ id: MODEL, name: "Local Responses fixture", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  const sdk = await import("@earendil-works/pi-coding-agent");
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false, refreshOnCreate: false,
  });
  const model = modelRuntime.getModel(PROVIDER, MODEL);
  assert.ok(model, modelRuntime.getError() ?? "local fixture model must exist; never fall back to a real model");
  assert.equal(model.baseUrl, `${origin}/v1`);
  manager = sdk.SessionManager.create(cwd, sessionDir);
  const settingsManager = sdk.SettingsManager.inMemory({
    compaction: { enabled: false }, cacheWarming: "off", transport: "sse",
    enableInstallTelemetry: false, enableAnalytics: false,
    retry: { enabled: retryEnabled, maxRetries: 1, baseDelayMs: DELAY_MS, maxAgentDelayMs: DELAY_MS,
      provider: { maxRetries: 0, timeoutMs: 2_000 } },
  });
  ({ session } = await sdk.createAgentSession({
    cwd, agentDir, modelRuntime, model, thinkingLevel: "off", settingsManager,
    sessionManager: manager, resourceLoader: emptyResources(sdk), noTools: "all", tools: [],
  }));
  assert.deepEqual(session.getActiveToolNames(), []);
  unsubscribe = session.subscribe((event) => {
    events.push(structuredClone(event));
    if (["agent_start", "agent_end", "auto_retry_start", "auto_retry_end", "agent_settled"].includes(event.type)) timeline.push(event.type);
    if (event.type === "message_end" && event.message.role === "assistant") timeline.push(`assistant_${event.message.stopReason}`);
    if (event.type === "entry_appended" && event.entry.type === "context_edit") timeline.push("recovery_omission");
  });
  return {
    sdk, session, manager, requests, events, timeline, sessionDir,
    async prompt() {
      // Deliberately exactly ONE prompt() call: no host-side retry/continue loop.
      await session.prompt(PROMPT);
      timeline.push("prompt_resolved");
      assert.equal(session.isStreaming, false);
      assert.equal(session.isRetrying, false);
      assert.equal(events.filter((event) => event.type === "agent_settled").length, 1);
      for (const request of requests) {
        assert.equal(request.method, "POST");
        assert.equal(request.url, "/v1/responses");
        assert.equal(request.authorization, `Bearer ${KEY}`);
        assert.equal(request.body.model, MODEL);
        assert.equal(request.body.stream, true);
        assert.equal(request.body.store, false);
        assert.ok(!request.body.tools?.length);
        assertOnePrompt(request.body.input);
      }
    },
  };
}

function readHistory(f) {
  const path = f.manager.getSessionFile();
  assert.ok(path.startsWith(f.sessionDir + sep), "session JSONL stays inside the fixture agentDir");
  const [header, ...entries] = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(header.type, "session");
  assert.deepEqual(entries, f.manager.getEntries(), "disk contains the complete raw history");
  assertOnePrompt(entries.filter((entry) => entry.type === "message").map((entry) => entry.message));
  assert.equal(f.events.filter((event) => event.type === "message_end" && event.message.role === "user").length, 1);
  return { entries, reopened: f.sdk.SessionManager.open(path, f.sessionDir) };
}

async function assertRecovered(t, failure) {
  const f = await setup(t, failure);
  await f.prompt();
  assert.equal(f.requests.length, 2, `one agent retry required for ${failure.diagnostic}; got ${JSON.stringify(f.events.filter((event) => event.type === "message_end" && event.message.role === "assistant").map((event) => event.message.errorMessage))}`);
  assert.equal(f.session.getLastAssistantText(), ANSWER);
  assert.deepEqual(f.timeline, [
    "agent_start", "http_request", "assistant_error", "agent_end", "auto_retry_start", "recovery_omission",
    "agent_start", "http_request", "assistant_stop", "auto_retry_end", "agent_end", "agent_settled", "prompt_resolved",
  ], "settled/prompt completion must follow the retry, not the first agent_end");
  const start = f.events.find((event) => event.type === "auto_retry_start");
  assert.equal(start.attempt, 1);
  assert.equal(start.maxAttempts, 1);
  assert.equal(start.delayMs, DELAY_MS);
  assert.ok(start.errorMessage.includes(failure.diagnostic));
  assert.deepEqual(f.events.find((event) => event.type === "auto_retry_end"), { type: "auto_retry_end", success: true, attempt: 1 });
  assert.deepEqual(f.events.filter((event) => event.type === "agent_end").map((event) => event.willRetry), [true, false]);
  assert.equal(f.events.filter((event) => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta").map((event) => event.assistantMessageEvent.delta).join(""), ANSWER);

  const { entries, reopened } = readHistory(f);
  const assistants = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.deepEqual(assistants.map((entry) => entry.message.stopReason), ["error", "stop"]);
  const [failed, success] = assistants;
  assert.ok(failed.message.errorMessage.includes(failure.diagnostic));
  assert.equal(failed.message.api, "openai-responses");
  assert.equal(success.message.responseId, "resp_local_fixture");
  assert.equal(success.message.usage.totalTokens, 18);
  // SDK 0.87.1 calls recovery_omission a context_edit, not a custom entry type.
  const omissions = entries.filter((entry) => entry.type === "context_edit");
  assert.equal(omissions.length, 1);
  const [omission] = omissions;
  assert.equal(omission.targetId, failed.id);
  assert.equal(omission.replacement, null);
  assert.ok(entries.indexOf(failed) < entries.indexOf(omission));
  assert.ok(entries.indexOf(omission) < entries.indexOf(success));
  assert.deepEqual(reopened.getEntry(failed.id), failed, "reopening does not delete the failed attempt");
  assert.deepEqual(f.requests[1].entries.find((entry) => entry.id === omission.id), omission);
  assert.deepEqual(f.requests[1].diskEntries.find((entry) => entry.id === omission.id), omission, "omission is on disk before the retry HTTP request");
  assert.deepEqual(f.requests[1].diskEntries.find((entry) => entry.id === failed.id), failed, "the failed attempt is also durable before retrying");
  assert.deepEqual(f.requests[0].body.input, f.requests[1].body.input, "retry reuses the original context without duplicating the prompt");
  const beforeOmission = f.sdk.buildSessionProjection(entries, failed.id);
  assert.deepEqual(projectedMessages(beforeOmission, failed.id), [failed.message], "without the edit, the raw failure still contributes context");
  for (const projection of [f.manager.buildSessionProjection(), reopened.buildSessionProjection(), f.requests[1].projection]) {
    assertOnePrompt(projection.messages);
    assert.deepEqual(projectedMessages(projection, failed.id), [], "recovery omission excludes only the failed attempt from model context");
    assert.ok(!projection.messages.some((message) => message.role === "assistant" && message.stopReason === "error"));
  }
  assert.deepEqual(reopened.buildSessionContext().messages, reopened.buildSessionProjection().messages);
  assertOnePrompt(f.session.messages);
  assert.deepEqual(f.session.messages.filter((message) => message.role === "assistant").map(text), [ANSWER]);
  assert.deepEqual(projectedMessages(reopened.buildSessionProjection(), success.id), [success.message]);
}

async function assertNotRetried(t, failure, enabled) {
  const f = await setup(t, failure, enabled);
  await f.prompt();
  assert.equal(f.requests.length, 1, "neither provider-level nor agent-level hidden retries");
  assert.deepEqual(f.timeline, ["agent_start", "http_request", "assistant_error", "agent_end", "agent_settled", "prompt_resolved"]);
  assert.equal(f.events.find((event) => event.type === "agent_end").willRetry, false);
  const { entries, reopened } = readHistory(f);
  const assistants = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.equal(assistants.length, 1);
  const [failed] = assistants;
  assert.equal(failed.message.stopReason, "error");
  assert.ok(failed.message.errorMessage.includes(failure.diagnostic));
  assert.equal(entries.filter((entry) => entry.type === "context_edit").length, 0);
  assert.deepEqual(projectedMessages(reopened.buildSessionProjection(), failed.id), [failed.message]);
  assertOnePrompt(f.session.messages);
  assertOnePrompt(reopened.buildSessionContext().messages);
}

// This pre-existing retryable status exercises the ENTIRE fixture/assertion path
// even while the encrypted-error classifier patch is absent (red/green control).
test("Responses local fixture control: HTTP 503 retries, streams, settles and durably omits the failure", OPTIONS, async (t) => {
  await assertRecovered(t, { status: 503, error: { type: "server_error", message: "Local service unavailable." }, diagnostic: "503" });
});

for (const failure of ENCRYPTED_ERRORS) {
  test(`Responses: ${failure.name} automatically recovers`, OPTIONS, (t) => assertRecovered(t, failure));
  test(`Responses: retry disabled leaves ${failure.name} terminal`, OPTIONS, (t) => assertNotRetried(t, failure, false));
}

for (const [name, error] of [
  ["generic encrypted-content wording", { type: "invalid_request_error", message: "Malformed encrypted content in the request." }],
  ["near-match verification wording", { type: "invalid_request_error", message: "The content could not be verified." }],
  ["unrelated HTTP 400", { type: "invalid_request_error", message: "Unsupported input field." }],
  ["quota denial overrides the encrypted diagnostic", { type: "invalid_request_error", code: "insufficient_quota", message: "The encrypted content could not be verified." }],
]) {
  test(`Responses whitelist excludes ${name}`, OPTIONS, (t) => assertNotRetried(t, { status: 400, error, diagnostic: error.message }, true));
}
