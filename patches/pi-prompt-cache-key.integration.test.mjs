// Run after apply-maintained.mjs. Loopback OpenAI Responses/Completions only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { clampOpenAIPromptCacheKey, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH } from '../node_modules/@earendil-works/pi-ai/dist/api/openai-prompt-cache.js';

test('clampOpenAIPromptCacheKey scopes by model id within 64 chars while preserving legacy single-arg behavior', () => {
  const sid = '01a2ca85-9762-70ee-94fc-8d0ab7f35670';
  assert.equal(clampOpenAIPromptCacheKey(undefined, 'gpt-6.3-astra-openai'), undefined);
  assert.equal(clampOpenAIPromptCacheKey(sid), sid);
  assert.equal(clampOpenAIPromptCacheKey(sid, ''), sid);

  const azureKey = clampOpenAIPromptCacheKey(sid, 'gpt-6.3-astra-azure');
  const openaiKey = clampOpenAIPromptCacheKey(sid, 'gpt-6.3-astra-openai');
  assert.notEqual(azureKey, openaiKey);
  assert.notEqual(azureKey, sid);
  assert.equal(azureKey, clampOpenAIPromptCacheKey(sid, 'gpt-6.3-astra-azure'));
  assert.ok(Array.from(azureKey).length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH);
  assert.ok(Array.from(openaiKey).length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH);

  const longSid = 'session-' + 'x'.repeat(120);
  const longA = clampOpenAIPromptCacheKey(longSid, 'model-a');
  const longB = clampOpenAIPromptCacheKey(longSid, 'model-b');
  assert.equal(Array.from(longA).length, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH);
  assert.equal(Array.from(longB).length, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH);
  assert.notEqual(longA, longB);
});

function sendResponses(res, model, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] };
  res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', item: { ...item, status: 'in_progress', content: [] } })}\n\n`);
  res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
  res.write(`data: ${JSON.stringify({ type: 'response.output_item.done', item })}\n\n`);
  res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', model, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`);
  res.end();
}

function sendCompletions(res, model, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const base = { id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

test('real SDK: switching models within one session changes prompt_cache_key and avoids gateway affinity collision', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-prompt-cache-key-'));
  const seen = [];
  const affinity = new Map();
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seen.push({ url: req.url, model: body.model, key: body.prompt_cache_key });
    if (body.prompt_cache_key) {
      const bound = affinity.get(body.prompt_cache_key);
      if (bound && bound !== body.model) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'gpt_cache_tpm_unavailable', message: `affinity bound to ${bound}` } }));
        return;
      }
      affinity.set(body.prompt_cache_key, body.model);
    }
    if (req.url === '/v1/responses') return sendResponses(res, body.model, `ok:${body.model}`);
    return sendCompletions(res, body.model, `ok:${body.model}`);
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
  writeFileSync(modelsPath, JSON.stringify({
    providers: {
      fixture: {
        baseUrl, api: 'openai-responses', apiKey: 'local-only',
        models: [
          { id: 'model-azure', name: 'model-azure', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 512, api: 'openai-responses' },
          { id: 'model-openai', name: 'model-openai', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 512, api: 'openai-responses' },
          { id: 'model-chat', name: 'model-chat', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 512, api: 'openai-completions', compat: { promptCacheKeyMode: 'enabled' } },
        ],
      },
    },
  }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath, refreshOnCreate: false });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await resourceLoader.reload();
  const modelAzure = modelRuntime.getModel('fixture', 'model-azure');
  const modelOpenai = modelRuntime.getModel('fixture', 'model-openai');
  const modelChat = modelRuntime.getModel('fixture', 'model-chat');
  ({ session } = await createAgentSession({
    cwd: root, agentDir: root, modelRuntime, model: modelAzure,
    sessionManager: SessionManager.inMemory(root), settingsManager, resourceLoader, tools: [],
  }));

  await session.prompt('turn 1');
  await session.prompt('turn 2');
  await session.setModel(modelOpenai);
  await session.prompt('turn 3');
  await session.setModel(modelChat);
  await session.prompt('turn 4');

  assert.equal(seen.length, 4);
  assert.equal(seen[0].key, seen[1].key, 'same model must reuse prompt_cache_key for cache hits');
  assert.notEqual(seen[0].key, seen[2].key, 'switching responses models must change prompt_cache_key');
  assert.notEqual(seen[2].key, seen[3].key, 'switching to completions model must change prompt_cache_key');
  assert.equal(seen[0].key, clampOpenAIPromptCacheKey(session.sessionId, 'model-azure'));
  assert.equal(seen[2].key, clampOpenAIPromptCacheKey(session.sessionId, 'model-openai'));
  assert.equal(seen[3].key, clampOpenAIPromptCacheKey(session.sessionId, 'model-chat'));
});
