// ../clean-test node --test patches/pi-retry-compat.test.mjs
// Installed JS is read only as fixture input. No package resolution, SDK startup,
// model, tools, network (even loopback), real history, or configuration.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test, { before } from 'node:test';
import { runInNewContext } from 'node:vm';

const root = dirname(import.meta.dirname);
const ai = 'node_modules/@earendil-works/pi-ai';
const sdk = 'node_modules/@earendil-works/pi-coding-agent';
const nested = `${sdk}/${ai}`;
const classifier = 'dist/utils/retry.js';
const responses = 'dist/api/openai-responses.js';
const shared = 'dist/api/openai-responses-shared.js';
const completions = 'dist/api/openai-completions.js';
const session = 'dist/core/agent-session.js';
const errorBody = 'dist/utils/error-body.js';
const provider = 'dist/utils/provider-retry.js';
const native = 'dist/utils/openrouter-finish-reason.js';
const scripts = ['encrypted-retry', 'retry-stream-ended', 'encrypted-content-strip', 'chat-finish-error'];
const contentFilter = 'content-filter-retry';
const poolQuota = 'pool-quota-retry';
const copiedScripts = [...scripts, contentFilter, poolQuota];
const script = name => `patches/apply-pi-${name}.mjs`;
const read = (...path) => readFileSync(join(...path), 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');

function fixture(t, duplicate = false) {
  const dir = mkdtempSync(join(root, '.pi-synthetic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'patches'));
  for (const file of ['patches/pi-patch.mjs', ...copiedScripts.map(script)]) {
    copyFileSync(join(root, file), join(dir, file));
  }
  for (const pkg of [sdk, ai, ...(duplicate ? [nested] : [])]) {
    const name = pkg === sdk ? sdk : ai;
    for (const file of pkg === sdk ? [session] : [classifier, responses, shared, completions, errorBody, provider, native]) {
      const target = join(dir, pkg, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, name, file), target);
    }
    writeFileSync(join(dir, pkg, 'package.json'), JSON.stringify({ name: name.slice('node_modules/'.length), version: '1.10.0' }));
  }
  return dir;
}

function patch(dir, name, reject) {
  const { status, stderr } = spawnSync(process.execPath, [script(name)], {
    cwd: dir, env: {}, encoding: 'utf8', timeout: 5000,
  });
  if (reject) {
    assert.equal(status, 1);
    assert.match(stderr, reject);
  } else assert.equal(status, 0, stderr);
}

function snapshot(dir) {
  return [join(sdk, session), ...[ai, nested].flatMap(pkg =>
    [classifier, responses, completions].map(file => join(pkg, file)))].map(file => {
    const path = join(dir, file);
    return [hash(read(path)), statSync(path).ino, statSync(path).mtimeMs];
  });
}

test('both classifier orders converge; all scripts preflight and no-op on reapplication', t => {
  const installs = [fixture(t, true), fixture(t, true)];
  for (const [index, dir] of installs.entries()) {
    const order = index ? [...scripts].reverse() : scripts;
    for (const name of order) patch(dir, name);
    patch(dir, contentFilter);
    patch(dir, poolQuota);
    const patched = snapshot(dir);
    for (const name of [...order, contentFilter, poolQuota]) patch(dir, name);
    assert.deepEqual(snapshot(dir), patched);
    for (const file of [classifier, responses, completions]) assert.equal(read(dir, ai, file), read(dir, nested, file));
  }
  assert.equal(read(installs[0], ai, classifier), read(installs[1], ai, classifier));
});

for (const [label, name, path, corrupt, expected] of [
  ['version', scripts[0], `${nested}/package.json`, f => writeFileSync(f, '{"name":"@earendil-works/pi-ai","version":"0.87.1"}'), /version/],
  ['name', scripts[1], `${ai}/package.json`, f => writeFileSync(f, '{"name":"wrong","version":"1.10.0"}'), /package/],
  ['nested drift', scripts[1], `${nested}/${classifier}`, f => writeFileSync(f, read(f) + ' '), /preimage/],
  ['provider drift', scripts[2], `${nested}/${provider}`, f => writeFileSync(f, ''), /preimage/],
  ['SDK drift', scripts[3], `${sdk}/${session}`, f => writeFileSync(f, read(f) + ' '), /preimage/],
  ['hard link', scripts[2], `${nested}/${responses}`, f => linkSync(f, `${f}.alias`), /unsafe/],
  ...['node_modules', `${ai}/package.json`, `${nested}/dist`, `${nested}/${completions}`].map(path =>
    [`symlink ${path}`, scripts[3], path, f => {
      renameSync(f, `${f}.real`);
      symlinkSync(`${f}.real`, f);
    }, /unsafe/]),
]) {
  test(`fail closed before any write: ${label}`, t => {
    const dir = fixture(t, true);
    corrupt(join(dir, path));
    const before = snapshot(dir);
    patch(dir, name, expected);
    assert.deepEqual(snapshot(dir), before);
  });
}

test('wrong postimage refuses both copies before writing', t => {
  const dir = fixture(t, true);
  const path = join(dir, script('retry-stream-ended'));
  writeFileSync(path, read(path).replace('"stream ended before",', '"wrong",'));
  const before = snapshot(dir);
  patch(dir, 'retry-stream-ended', /postimage/);
  assert.deepEqual(snapshot(dir), before);
});

// Run only preflighted copies. Strip static import/export declarations, injecting
// the few collaborators the synthetic stream and session methods actually use.
function evaluate(source, expression, globals = {}) {
  const code = source.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
  return runInNewContext(`"use strict";\n${code}\n${expression}`, {
    AbortController, Error, Object, Headers, setTimeout, clearTimeout, ...globals,
  });
}
const retryExports = '({ isRetryableAssistantError, retryAssistantCall, retryDelayMs })';
let dir, original, retry, AgentSession, responseApi, unmodified;
before(t => {
  dir = fixture(t);
  unmodified = read(dir, ai, classifier);
  for (const name of [...scripts, contentFilter, poolQuota]) patch(dir, name);
  original = evaluate(unmodified, retryExports);
  retry = evaluate(read(dir, ai, classifier), retryExports);
  responseApi = evaluate(read(dir, ai, shared), '({ prepareResponsesPrompt, processResponsesStream })', {
    resolveTranscript: context => context, resolveTranscriptTools: () => ({ requestTools: [] }),
    transformMessages: messages => messages, sanitizeSurrogates: text => text, calculateCost: () => {},
  });
  AgentSession = evaluate(read(dir, sdk, session), 'AgentSession', {
    ...retry, isContextOverflow: m => !!m.overflow, sleep: async () => {},
  });
});

const failure = errorMessage => ({ role: 'assistant', stopReason: 'error', content: [], errorMessage });
const encrypted = '400 {"code":"invalid_encrypted_content"}';
const ended = 'Upstream stream ended before the terminal event';

test('local-reference 0b818ae8: only declared pattern edits; retry logic is byte-identical', () => {
  const reverted = read(dir, ai, classifier)
    .replace(String.raw`    "\\binvalid_encrypted_content\\b",
    "encrypted content for item [^\\r\\n]*could not be verified",
    "encrypted content could not be verified",
    "encrypted content could not be decrypted or parsed",
`, '')
    .replace('    "stream ended before",', `    "stream ended before message_stop",
    "stream ended before a terminal response event",`)
    .replace(`
    // An OpenAI-compatible stream that ended with content moderation (\`content_filter\`);
    // gateways may reject one attempt while a retry succeeds. See \`mapStopReason\`.
    "provider finish_reason: content_filter",`, '')
    .replace(`function isPoolQuotaRateLimit(message) {
    if (!Array.isArray(message.content) || message.content.length !== 0) return false;
    const text = message.errorMessage;
    return !/\\binsufficient_quota\\b/i.test(text)
        && /\\bRESOURCE_EXHAUSTED\\b/i.test(text)
        && /Quota exceeded for metric:\\s*\\S*generate_content_[a-z0-9_]+/i.test(text)
        && /\\b(?:tokens|requests) per minute\\b/i.test(text);
}
`, '')
    .replace('    if (isPoolQuotaRateLimit(message)) return true;\n', '');
  assert.equal(reverted, unmodified);
});

test('legacy classifier positives and exclusions, preserving native deny-list priority', () => {
  for (const text of [encrypted, 'ENCRYPTED CONTENT FOR ITEM rs_x COULD NOT BE VERIFIED',
    'encrypted content could not be verified', 'encrypted content could not be decrypted or parsed', ended]) {
    assert.equal(original.isRetryableAssistantError(failure(text)), false, text);
    assert.equal(retry.isRetryableAssistantError(failure(text)), true, text);
    for (const stopReason of ['aborted', 'stop']) {
      assert.equal(retry.isRetryableAssistantError({ ...failure(text), stopReason }), false);
    }
    for (const limit of ['insufficient_quota', 'billing', 'quota exceeded', 'out of budget']) {
      assert.equal(retry.isRetryableAssistantError(failure(`${limit} ${text}`)), false);
    }
  }
  for (const text of ['400 invalid_request_error', '401 invalid_api_key', '403 access denied',
    'invalid_encrypted_content_suffix', 'preinvalid_encrypted_content', 'invalid thinking signature',
    'encrypted content for item x\rcould not be verified', 'encrypted content for item x\ncould not be verified',
    'missing encrypted_content', 'stream ended', 'ended before', 'stream closed']) {
    assert.equal(retry.isRetryableAssistantError(failure(text)), false, text);
  }
  for (const text of ['503 service unavailable', 'fetch failed', 'stream ended before message_stop',
    'stream ended before a terminal response event', 'ended without']) {
    assert.equal(original.isRetryableAssistantError(failure(text)), true, text);
    assert.equal(retry.isRetryableAssistantError(failure(text)), true, text);
  }
});

for (const text of [encrypted, ended]) {
  test(`existing retryAssistantCall budget, backoff, cancellation and callbacks: ${text}`, async () => {
    const policy = { enabled: true, maxRetries: 2, baseDelayMs: 0 };
    const failed = Object.freeze(failure(text));
    for (const [settings, expected] of [[undefined, 1], [{ ...policy, enabled: false }, 1],
      [{ ...policy, maxRetries: 0 }, 1], [policy, 3]]) {
      let calls = 0;
      const result = await retry.retryAssistantCall(async () => { calls++; return failed; }, settings);
      assert.equal(calls, expected);
      assert.equal(result, failed);
    }
    const events = [];
    const success = { stopReason: 'stop' };
    const result = await retry.retryAssistantCall(async () => events.length ? success : failed, policy, undefined, {
      onRetryScheduled: (...args) => events.push(args), onRetryAttemptStart: () => events.push('start'),
      onRetryFinished: (...args) => events.push(args),
    });
    assert.equal(result, success);
    assert.deepEqual(events, [[1, 2, 0, text], 'start', [true, 1]]);
    const controller = new AbortController();
    let calls = 0;
    const cancelled = await retry.retryAssistantCall(async () => { calls++; return failed; }, policy, controller.signal,
      { onRetryScheduled: () => controller.abort() });
    assert.equal(cancelled.stopReason, 'aborted');
    assert.equal(calls, 1);
    assert.deepEqual([1, 2, 3, 4].map(n => retry.retryDelayMs({ baseDelayMs: 2000, maxAgentDelayMs: 6000 }, n)),
      [2000, 4000, 6000, 6000]);
  });
}

// Execute the two copied stream() functions with an in-memory, finite client.
// The SDK's retryProviderRequest, response hooks, choice and Responses event
// loops and error mapping run. Supply { messages } instead of prebuilt params
// to exercise the Responses request builder on a normalized synthetic transcript.
async function simulate(file, replies, params = {}, options = {}, router = false) {
  const calls = [], statuses = [], warnings = [];
  const create = (body, request) => ({
    async withResponse() {
      const reply = replies[calls.length];
      calls.push({ body, request });
      if (reply === undefined) throw new Error('Unexpected send');
      if (reply instanceof Error) throw reply;
      return { data: reply, response: { status: 200, headers: {} } };
    },
  });
  class Events {
    completion = Promise.withResolvers();
    push(event) {
      if (event.type === 'error') this.completion.resolve(event.error);
      if (event.type === 'done') this.completion.resolve(event.message);
    }
    end() { this.completion.reject(new Error('Missing terminal event')); }
  }
  const source = [errorBody, provider, native, file].map(f => read(dir, ai, f)).join('\n');
  const stream = evaluate(source, `
    getClientApiKey = () => undefined;
    createClient = () => fakeClient;
    if (!payload.messages) buildParams = () => payload;
    stream`, {
    ...responseApi, resolveSamplingParams: () => undefined,
    fakeClient: { responses: { create }, chat: { completions: { create } } }, payload: params,
    AssistantMessageEventStream: Events, resolveTranscript: context => context,
    getDeclaredTools: () => [], createGrammarToolInputProperties: () => new Map(),
    headersToRecord: () => ({}), isOpenRouterModel: () => router,
    OPENAI_COMPLETIONS_REASONING_FIELDS: ['reasoning_content'],
    ToolCallArgumentsStream: class { append(value) { return value; } finish() { return {}; } },
    console: { warn: message => warnings.push(message) },
  });
  const api = file === responses ? 'openai-responses' : 'openai-completions';
  const model = { api, provider: 'fixture', id: 'fixture', baseUrl: '', reasoning: true };
  const events = stream(model, { messages: params.messages ?? [] }, {
    cacheRetention: 'none', onResponse: ({ status }) => statuses.push(status), ...options,
  });
  const message = await events.completion.promise;
  assert.ok(calls.length <= replies.length, 'no unscripted retries');
  return { message, calls, statuses, warnings };
}

const rejection = (message = 'bad request', error = { code: 'invalid_encrypted_content' }) =>
  Object.assign(new Error(message), { status: 400, headers: undefined, error });
const reasoning = Object.freeze({ type: 'reasoning', id: 'rs_1', summary: ['summary'], encrypted_content: 'opaque' });
const payload = Object.freeze({ input: Object.freeze([reasoning]), store: false });
const ok = [{ type: 'response.completed', response: { id: 'fixture', status: 'completed' } }];

test('Responses: 1.10 request builder carries an opaque signature into input, without mutating history', async () => {
  const signature = JSON.stringify({ ...reasoning, summary: [{ type: 'summary_text', text: 'summary' }] });
  const messages = [{ role: 'assistant', provider: 'fixture', api: 'openai-responses', model: 'fixture',
    content: [{ type: 'thinking', thinking: 'summary', thinkingSignature: signature }] },
    { role: 'user', content: 'fixture' }];
  const f = await simulate(responses, [rejection(), ok], { messages }, { reasoningEffort: 'medium' });
  assert.equal(f.message.stopReason, 'stop', f.message.errorMessage);
  assert.equal(f.message.responseId, 'fixture');
  const [first, second] = f.calls.map(call => structuredClone(call.body));
  assert.equal(first.store, false);
  assert.deepEqual(first.include, ['reasoning.encrypted_content']);
  assert.deepEqual(first.input[0], JSON.parse(signature));
  delete first.input[0].encrypted_content;
  assert.deepEqual(second, first);
  assert.equal(messages[0].content[0].thinkingSignature, signature);
});

test('Responses: preserve provider retry count and retry-delay limit rather than implementing a second policy', async () => {
  const transient = Object.assign(new Error('busy'), { status: 503, headers: new Headers({ 'retry-after-ms': '1' }) });
  const attempts = await simulate(responses, [transient, transient], payload, { maxRetries: 1 });
  assert.deepEqual(attempts.statuses, [503, 503]);
  assert.equal(attempts.message.stopReason, 'error');
  assert.ok(attempts.calls.every(c => c.body === payload));
  transient.headers.set('retry-after-ms', '2000');
  const capped = await simulate(responses, [transient], payload, { maxRetries: 2, maxRetryDelayMs: 1 });
  assert.deepEqual(capped.statuses, [503]);
  assert.match(capped.message.errorMessage, /retry delay/);
});

test('Responses: one rejected send, immutable ciphertext-only projection, same hooks and request options', async () => {
  const other = [{ type: 'message', encrypted_content: 'unchanged' }, { type: 'reasoning', encrypted_content: '' },
    { type: 'reasoning', encrypted_content: 1 }, null];
  const params = { ...payload, input: [reasoning, ...other, { ...reasoning, id: 'rs_2' }] };
  const controller = new AbortController();
  let builds = 0;
  const f = await simulate(responses, [rejection(), ok], payload, {
    signal: controller.signal, maxRetries: 0, timeoutMs: 123, onPayload() { builds++; return params; },
  });
  assert.equal(f.message.stopReason, 'stop', f.message.errorMessage);
  assert.equal(builds, 1);
  assert.deepEqual(f.statuses, [400, 200]);
  assert.equal(f.warnings.length, 1);
  assert.equal(f.calls.length, 2);
  const [initial, fallback] = f.calls;
  assert.equal(initial.body, params);
  assert.equal(initial.request, fallback.request);
  assert.equal(fallback.request.signal, controller.signal);
  assert.equal(fallback.request.timeout, 123);
  assert.equal(fallback.request.maxRetries, 0);
  assert.equal(initial.body.input.at(-1).encrypted_content, 'opaque');
  const kept = { type: 'reasoning', id: 'rs_1', summary: ['summary'] };
  assert.deepEqual(structuredClone(fallback.body), { store: false, input: [kept, ...other, { ...kept, id: 'rs_2' }] });
  for (const [i, item] of other.entries()) assert.equal(fallback.body.input[i + 1], item);
});

test('Responses: legacy verification phrases, at most one fallback even on repeated rejection', async () => {
  for (const message of ['invalid_encrypted_content', 'Encrypted content for item rs_x could not be verified',
    'encrypted content could not be verified', 'Encrypted content could not be decrypted or parsed']) {
    const f = await simulate(responses, [rejection(message, null), rejection()], payload);
    assert.deepEqual(f.statuses, [400, 400]);
    assert.equal(f.message.stopReason, 'error');
    assert.equal(retry.isRetryableAssistantError(f.message), true);
  }
});

test('Responses: no fallback on success, unrelated errors, absent ciphertext, abort, callback or decoding failure', async () => {
  const first = await simulate(responses, [ok], payload);
  assert.equal(first.message.stopReason, 'stop');
  assert.equal(first.calls[0].body, payload);
  const controller = new AbortController();
  const throwHint = () => { throw new Error('invalid_encrypted_content'); };
  for (const [reply, params = payload, opts] of [
    [rejection('invalid_request_error', null)], [rejection('401 invalid_api_key', null)],
    [rejection('insufficient_quota', null)], [rejection(), {}], [rejection(), { input: 'string' }],
    [rejection(), { input: [{ type: 'reasoning', encrypted_content: '' }, { type: 'other', encrypted_content: 'x' }] }],
    [rejection(), payload, { onResponse: throwHint }], [ok, payload, { onResponse: throwHint }],
    [[{ type: 'error', code: 'invalid_encrypted_content', message: 'after start' }]],
    [rejection(), payload, { signal: controller.signal, onResponse: () => controller.abort() }],
  ]) {
    const f = await simulate(responses, [reply], params, opts);
    assert.equal(f.message.stopReason, opts?.signal ? 'aborted' : 'error');
    assert.equal(f.calls.length, 1);
    assert.equal(f.warnings.length, 0);
  }
});

const partial = { delta: { content: 'partial', reasoning_content: 'thinking' } };
const finish = { finish_reason: 'error' };
async function chat(choices, router) {
  const f = await simulate(completions, [choices.map(choice => ({ choices: [choice] }))], {}, {}, router);
  assert.equal(f.message.stopReason, 'error');
  assert.ok(f.message.rawStopReason, f.message.errorMessage);
  return f.message;
}

// No constructor or agent loop. Exercise the actual session decision, budget,
// context_edit omission and post-run paths against a tiny in-memory projection.
function state(settings = {}, history = []) {
  const events = [], edits = [];
  const messages = [...history];
  const agent = { state: { messages: [...history] }, hasQueuedMessages: () => false };
  const session = Object.assign(Object.create(AgentSession.prototype), {
    agent, events, edits, _retryAttempt: 0, _entryIdsByMessage: new Map(),
    settingsManager: { getRetrySettings: () => ({ enabled: true, maxRetries: 100, baseDelayMs: 25, ...settings }) },
    sessionManager: {
      appendContextEdit: (id, replacement) => edits.push([id, replacement]), getEntry: () => undefined,
    },
    _refreshFinalizedContext() { agent.state.messages = messages.filter((_, i) => !edits.some(([id]) => id === i + 1)); },
    _modelForMessage: () => ({}), _checkCompaction: async () => false,
    _emit: event => events.push(event),
    async decide(message) {
      messages.push(message);
      agent.state.messages.push(message);
      this._entryIdsByMessage.set(message, messages.length);
      this._lastAssistantMessage = message;
      const prediction = this._willRetryAfterAgentEnd({ messages: [message] });
      const actual = await this._handlePostAgentRun();
      assert.equal(actual, prediction);
      return actual;
    },
  });
  return session;
}

test('Chat: one bare text/thinking retry even at 100; omit just the failed attempt, never submit a prompt or tool', async () => {
  const message = await chat([partial, finish]);
  assert.equal(message.errorMessage, 'Provider finish_reason: error');
  assert.deepEqual(Array.from(message.content, b => b.type), ['thinking', 'text']);
  const history = [{ role: 'user', content: 'fixture' }, { role: 'assistant', stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'done' }] }, { role: 'toolResult', toolCallId: 'done' }];
  const f = state({}, history);
  assert.equal(await f.decide(message), true);
  assert.equal(f._failedResponse, message);
  assert.deepEqual(f.edits, [[4, null]]);
  assert.deepEqual(f.agent.state.messages, history);
  assert.equal(await f.decide(structuredClone(message)), false);
  assert.deepEqual(f.events.map(e => [e.type, e.attempt, e.maxAttempts, e.delayMs, e.success]), [
    ['auto_retry_start', 1, 1, 25, undefined], ['auto_retry_end', 1, undefined, undefined, false],
  ]);
  assert.equal(f.edits.length, 1);
  for (const settings of [{ enabled: false }, { maxRetries: 0 }]) {
    const disabled = state(settings);
    assert.equal(await disabled.decide(message), false);
    assert.equal(disabled.events.length, 0);
  }
});

test('Chat: 1.10 generic matcher must not bypass legacy session exclusions, including decorated native errors', async () => {
  const bare = await chat([partial, finish]);
  const unsafe = await chat([partial, { ...finish, error: { code: 'not a code', message: 'do not echo' } }]);
  assert.equal(unsafe.errorMessage, 'Provider finish_reason: error (upstream diagnostic)');
  const nativeChoice = { ...finish, native_finish_reason: 'content_filter' };
  const decorated = await chat([partial, nativeChoice], true);
  assert.equal(decorated.rawStopReason, 'error.content_filter');
  assert.equal(original.isRetryableAssistantError(decorated), true);
  const tool = await chat([partial, { delta: { tool_calls: [{ index: 0, function: { arguments: '{' } }] } }, finish]);
  assert.ok(tool.content.some(block => block.type === 'toolCall'));
  for (const message of [unsafe, decorated, tool, await chat([finish]), await chat([partial, nativeChoice]),
    await chat([partial, { native_finish_reason: 'content_filter' }, finish]),
    await chat([partial, { error: { code: '503' } }, finish]), await chat([partial, { delta: { refusal: 'no' } }, finish]),
    { ...bare, api: 'openai-responses' },
    { ...bare, rawStopReason: undefined }, { ...bare, stopReason: 'aborted' }, { ...bare, overflow: true },
    { ...bare, content: [{ type: 'unknown' }] }]) {
    const f = state();
    assert.equal(await f.decide(message), false, message.errorMessage);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.events, []);
  }
  for (const block of bare.content) assert.equal(state()._isRetryableError({ ...bare, content: [block] }), true);
});

test('Chat: finish_reason content_filter joins the configured auto-retry budget', async () => {
  const message = await chat([partial, { finish_reason: 'content_filter' }]);
  assert.equal(message.stopReason, 'error');
  assert.equal(message.errorMessage, 'Provider finish_reason: content_filter');
  assert.equal(retry.isRetryableAssistantError(message), true);
  assert.equal(retry.isRetryableAssistantError({ ...message, stopReason: 'aborted' }), false);
  const bounded = state({ maxRetries: 2 });
  for (const expected of [true, true, false]) assert.equal(await bounded.decide(structuredClone(message)), expected);
  assert.deepEqual(bounded.events.slice(0, 2).map(e => [e.type, e.maxAttempts, e.delayMs]), [
    ['auto_retry_start', 2, 25], ['auto_retry_start', 2, 50],
  ]);
  assert.deepEqual({ ...bounded.events.at(-1) }, {
    type: 'auto_retry_end', success: false, attempt: 2, finalError: 'Provider finish_reason: content_filter',
  });
  const disabled = state({ enabled: false });
  assert.equal(await disabled.decide(structuredClone(message)), false);
  assert.equal(disabled.events.length, 0);
});

test('pool quota classifier admits only empty per-minute RESOURCE_EXHAUSTED metric errors', () => {
  const real = '429: {"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 2000000, model: gemini-4-hydrogen, description: Generate content input tokens per minute limit exceeded on Tier 1. Please retry in 20.071548517s.","status":"RESOURCE_EXHAUSTED","type":"upstream_error"}';
  assert.equal(retry.isRetryableAssistantError({ ...failure(real), content: [] }), true);
  assert.equal(retry.isRetryableAssistantError({ ...failure(real), content: [{ type: 'text', text: 'partial' }] }), false);
  assert.equal(retry.isRetryableAssistantError({ ...failure(real.replace('per minute', 'per day')), content: [] }), false);
  assert.equal(retry.isRetryableAssistantError({ ...failure(real.replace('RESOURCE_EXHAUSTED', 'PERMISSION_DENIED')), content: [] }), false);
  assert.equal(retry.isRetryableAssistantError({ ...failure(real + ' insufficient_quota'), content: [] }), false);
  assert.equal(retry.isRetryableAssistantError({ ...failure(real), stopReason: 'aborted', content: [] }), false);
});

test('Responses without ciphertext: only the configured outer budget can schedule recovery', async () => {
  const f = await simulate(responses, [rejection()], { input: [] });
  assert.deepEqual(f.statuses, [400]);
  assert.equal(await state({ enabled: false }).decide(f.message), false);
  const enabled = state({ maxRetries: 1 });
  assert.equal(await enabled.decide(f.message), true);
  assert.equal(await enabled.decide(structuredClone(f.message)), false);
  assert.deepEqual(enabled.edits, [[1, null]]);
  const quota = await simulate(responses, [rejection('denied', {
    code: 'insufficient_quota', message: 'Encrypted content could not be verified.',
  })], { input: [] });
  assert.equal(await state().decide(quota.message), false);
});

test('AgentSession still uses configured budget for other errors; a prior attempt rules out a bare Chat retry', async () => {
  const f = state({ maxRetries: 3 });
  assert.equal(await f.decide(failure('503 service unavailable')), true);
  assert.equal(f.events[0].maxAttempts, 3);
  assert.equal(await f.decide(await chat([partial, finish])), false);
  for (const error of [encrypted, ended]) {
    const bounded = state({ maxRetries: 2 });
    for (const expected of [true, true, false]) assert.equal(await bounded.decide(failure(error)), expected);
    assert.deepEqual(bounded.events.slice(0, 2).map(e => [e.maxAttempts, e.delayMs]), [[2, 25], [2, 50]]);
  }
});
