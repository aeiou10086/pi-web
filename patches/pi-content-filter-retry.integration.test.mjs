// Run after apply-maintained.mjs. Loopback openai-completions fixture only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRetryableAssistantError } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const MODEL = 'fixture-chat-model';
const ANSWER = 'fixture completion';

test('direct content_filter is retryable; aborted and bare code are not', () => {
  const message = { stopReason: 'error', errorMessage: 'Provider finish_reason: content_filter', content: [] };
  assert.equal(isRetryableAssistantError(message), true);
  assert.equal(isRetryableAssistantError({ ...message, stopReason: 'aborted' }), false);
  for (const errorMessage of ['content_filter', 'Provider finish_reason: length']) {
    assert.equal(isRetryableAssistantError({ ...message, errorMessage }), false, errorMessage);
  }
});

function sendChatStream(res, finishReason, text = '') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const base = { id: 'chatcmpl_local_fixture', object: 'chat.completion.chunk', created: 1, model: MODEL };
  if (text) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

for (const scenario of ['recover', 'disabled', 'exhausted']) {
  test(`real SDK / chat content_filter: ${scenario}`, { timeout: 20000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pi-content-filter-test-'));
    const requests = [], events = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push({ url: req.url, body: JSON.parse(raw) });
      if (scenario === 'recover' && requests.length === 2) return sendChatStream(res, 'stop', ANSWER);
      return sendChatStream(res, 'content_filter', 'partial');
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
    assert.equal(requests.length, scenario === 'recover' ? 2 : scenario === 'exhausted' ? 2 : 1);
    assert.ok(requests.every(r => r.url === '/v1/chat/completions'));
    assert.ok(requests.every(r => r.body.model === MODEL));
    assert.equal(requests[0].body.messages.filter(m => m.role === 'user').length, 1);
    assert.equal(requests[0].body.messages.some(m => m.role === 'assistant'), false);
    if (scenario !== 'disabled') {
      assert.equal(requests[1].body.messages.filter(m => m.role === 'user').length, 1);
      assert.equal(requests[1].body.messages.some(m => m.role === 'assistant'), false, 'the rejected partial attempt is omitted');
      assert.deepEqual(events.map(e => e.type), ['auto_retry_start', 'auto_retry_end']);
      assert.equal(events[0].delayMs, 10);
      assert.equal(events[0].errorMessage, 'Provider finish_reason: content_filter');
      assert.equal(events[1].success, scenario === 'recover');
    } else {
      assert.equal(events.length, 0);
    }
    assert.equal(sessionManager.getEntries().filter(e => e.type === 'message' && e.message.role === 'user').length, 1);
    if (scenario === 'recover') assert.equal(session.getLastAssistantText(), ANSWER);
  });
}
