// Run after apply-maintained.mjs. Loopback openai-completions fixture only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRetryableAssistantError, retryDelayMs } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const MODEL = 'fixture-chat-model';
const ANSWER = 'fixture completion';
const QUOTA_MESSAGE = 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 2000000, model: gemini-4-hydrogen, description: Generate content input tokens per minute limit exceeded on Tier 1. Please retry in 20.071548517s.';
const quotaError = (message = QUOTA_MESSAGE) => ({
  code: 429, message, param: '', status: 'RESOURCE_EXHAUSTED', type: 'upstream_error',
});

test('pool per-minute quota is retryable; hard quota, partial output and aborts stay excluded', () => {
  const text = `429: ${JSON.stringify(quotaError())}`;
  const error = (errorMessage, content = []) => ({ stopReason: 'error', errorMessage, content });
  assert.equal(isRetryableAssistantError(error(text)), true);
  assert.equal(isRetryableAssistantError(error(text, [{ type: 'text', text: 'partial' }])), false);
  assert.equal(isRetryableAssistantError(error(`429: ${JSON.stringify(quotaError(QUOTA_MESSAGE.replace('per minute', 'per day')))}`)), false);
  assert.equal(isRetryableAssistantError(error(`429: ${JSON.stringify({ ...quotaError(), status: 'PERMISSION_DENIED' })}`)), false);
  assert.equal(isRetryableAssistantError(error(text + ' insufficient_quota')), false);
  assert.equal(isRetryableAssistantError({ ...error(text), stopReason: 'aborted' }), false);
  assert.equal(retryDelayMs({ baseDelayMs: 5000, maxAgentDelayMs: 120000 }, 1, text), 20072);
});

function sendChatCompletion(res, finishReason, text = '') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const base = { id: 'chatcmpl_local_fixture', object: 'chat.completion.chunk', created: 1, model: MODEL };
  if (text) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

for (const scenario of ['recover', 'disabled', 'exhausted', 'hard']) {
  test(`real SDK / pooled per-minute quota 429: ${scenario}`, { timeout: 20000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pi-pool-quota-test-'));
    const requests = [], events = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push({ url: req.url, body: JSON.parse(raw) });
      if (scenario === 'recover' && requests.length === 2) return sendChatCompletion(res, 'stop', ANSWER);
      const message = scenario === 'hard' ? QUOTA_MESSAGE.replace('per minute', 'per day') : QUOTA_MESSAGE.replace('20.071548517s', '0.05s');
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify(quotaError(message)));
    });
    let session;
    t.after(async () => {
      server.closeAllConnections(); server.close();
      await session?.abort(); session?.dispose();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const modelsPath = join(root, 'models.json');
    writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: { baseUrl, api: 'openai-completions', apiKey: 'local-only',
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
    });
    await session.prompt('fixture');
    const shouldRetry = scenario === 'recover' || scenario === 'exhausted';
    assert.equal(requests.length, shouldRetry ? 2 : 1);
    assert.ok(requests.every(r => r.url === '/v1/chat/completions'));
    assert.equal(requests[0].body.messages.filter(m => m.role === 'user').length, 1);
    assert.equal(requests[0].body.messages.some(m => m.role === 'assistant'), false);
    if (shouldRetry) {
      assert.equal(requests[1].body.messages.filter(m => m.role === 'user').length, 1);
      assert.equal(requests[1].body.messages.some(m => m.role === 'assistant'), false);
      assert.deepEqual(events.map(e => e.type), ['auto_retry_start', 'auto_retry_end']);
      assert.equal(events[0].delayMs, 50);
      assert.match(events[0].errorMessage, /Quota exceeded for metric:.*generate_content_paid_tier_input_token_count/);
      assert.equal(events[1].success, scenario === 'recover');
    } else {
      assert.equal(events.length, 0);
    }
    if (scenario === 'recover') assert.equal(session.getLastAssistantText(), ANSWER);
  });
}
