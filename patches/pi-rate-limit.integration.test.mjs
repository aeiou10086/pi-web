// Run after apply-maintained.mjs. Only generated settings and loopback Responses requests.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/compat';
import { retryDelayMs } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const MODEL = 'fixture-model';
const ANSWER = 'fixture completion';
const LIMIT = 'Rate limit reached for fixture on tokens per min (TPM): Limit 4000000, Used 3955395, Requested 195489. Please try again in 2.264s. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/settings/organization/billing/overview.';
const failure = (errorMessage, content = []) => ({ stopReason: 'error', errorMessage, content });

test('TPM guidance is not billing failure; delay respects server floor and configured cap', () => {
  const policy = { baseDelayMs: 2000, maxAgentDelayMs: 60000 };
  for (const text of [LIMIT, LIMIT.replace('settings/organization', 'account').replace('Limit ', 'Limit: '), 'rate_limit_exceeded: exceeded token rate limit']) {
    assert.equal(isRetryableAssistantError(failure(text)), true);
  }
  assert.equal(retryDelayMs(policy, 1, LIMIT), 2264);
  assert.equal(retryDelayMs(policy, 2, LIMIT), 4000);
  assert.equal(retryDelayMs(policy, 1, '429 retry after 90 seconds'), 60000);
  assert.equal(retryDelayMs(policy, 1, '503 retry after 3s'), 2000);
  for (const extra of ['insufficient_quota', 'billing disabled', 'insufficient balance', 'hard limit', 'out of budget', 'quota exceeded', 'payment required']) {
    assert.equal(isRetryableAssistantError(failure(`${LIMIT} ${extra}`)), false);
  }
  assert.equal(isRetryableAssistantError(failure(LIMIT.replace('195489', '5000000'))), false);
  assert.equal(isRetryableAssistantError(failure(LIMIT, [{ type: 'text', text: 'partial' }])), false);
  assert.equal(isRetryableAssistantError(failure('429 rate limit', [{ type: 'toolCall' }])), false);
  assert.equal(isRetryableAssistantError(failure('429 billing')), false);
  assert.equal(isRetryableAssistantError({ ...failure(LIMIT), stopReason: 'aborted' }), false);
});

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

for (const scenario of ['recover', 'disabled', 'quota', 'cancel', 'exhausted']) {
  test(`real SDK / Responses 429: ${scenario}`, { timeout: 20000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pi-rate-test-'));
    const times = [], counts = [], events = [];
    const server = createServer(async (req, res) => {
      times.push(Date.now());
      let raw = '';
      for await (const chunk of req) raw += chunk;
      counts.push(JSON.parse(raw).input.filter(m => m.role === 'user').length);
      if (times.length === 2 && scenario === 'recover') return sendResponsesStream(res);
      const message = scenario === 'quota' ? `${LIMIT} insufficient_quota` : scenario === 'cancel' ? LIMIT : LIMIT.replace('2.264s', '0.15s');
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message } }));
    });
    let session;
    t.after(async () => {
      server.closeAllConnections(); server.close();
      await session?.abort(); session?.dispose();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (request, options) => {
      assert.equal(String(request.url ?? request), `${baseUrl}/responses`);
      return original(request, { ...options, redirect: 'error' });
    });
    const modelsPath = join(root, 'models.json');
    writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: { baseUrl, api: 'openai-responses', apiKey: 'local-only',
      models: [{ id: MODEL, name: MODEL, reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 512 }] } } }));
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath,
      modelsStorePath: join(root, 'models-store.json'), allowModelNetwork: false, refreshOnCreate: false });
    const model = modelRuntime.getModel('fixture', MODEL);
    assert.equal(model?.baseUrl, baseUrl);
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: scenario !== 'disabled', maxRetries: 1,
      baseDelayMs: 10, maxAgentDelayMs: 5000, provider: { maxRetries: 0 } }, compaction: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true,
      noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true });
    await resourceLoader.reload();
    const sessionManager = SessionManager.inMemory(root);
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime, sessionManager,
      settingsManager, resourceLoader, tools: [], noTools: 'all', thinkingLevel: 'off' }));
    session.subscribe(e => {
      if (e.type === 'auto_retry_start' || e.type === 'auto_retry_end') events.push(e);
      if (scenario === 'cancel' && e.type === 'auto_retry_start') setImmediate(() => session.abortRetry());
    });
    await session.prompt('fixture');
    const again = scenario === 'recover' || scenario === 'exhausted';
    assert.deepEqual(counts, again ? [1, 1] : [1]);
    assert.equal(sessionManager.getEntries().filter(e => e.type === 'message' && e.message.role === 'user').length, 1);
    assert.ok(sessionManager.getEntries().some(e => e.type === 'message' && e.message.errorMessage?.includes('billing/overview')));
    if (again || scenario === 'cancel') {
      assert.deepEqual(events.map(e => e.type), ['auto_retry_start', 'auto_retry_end']);
      assert.equal(events[0].delayMs, scenario === 'cancel' ? 2264 : 150);
      assert.equal(events[1].success, scenario === 'recover');
      if (again) assert.ok(times[1] - times[0] >= 140);
    } else assert.equal(events.length, 0);
    if (scenario === 'recover') assert.equal(session.getLastAssistantText(), ANSWER);
  });
}
