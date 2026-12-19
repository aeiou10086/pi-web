import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as web from './web/notify.js';
import * as terminal from './terminal/pi-terminal-notify-0842-r2.ts';

// Exercise the actual sender argument builders, but never launch a process.
function fixture(rpc, mode, role, events) {
  const calls = [];
  const handlers = new Map();
  const controller = new AbortController();
  const session = { name: 'old', managerName: '', id: '12345678-abcd' };
  const pi = {
    events,
    on: (name, fn) => handlers.set(name, fn), registerCommand() {},
    getSessionName: () => session.name,
  };
  const ctx = {
    mode: mode ?? (rpc ? 'rpc' : 'tui'), signal: controller.signal,
    isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: {
      getSessionName: () => session.managerName,
      getSessionId: () => session.id,
    },
  };
  const fake = {
    platform: 'darwin',
    spawn(...args) {
      calls.push(args);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
    execute(file, args, opts, done) { calls.push([file, args, opts]); done(null); },
  };
  if (rpc) web.createWebNotifier(pi, { role, send: web.createNativeSender(fake) });
  else terminal.install(pi, { platform: 'darwin', send: terminal.createNativeSender(fake) });
  const emit = (name, event = {}) => handlers.get(name)?.(event, ctx);
  emit('session_start');
  function start() {
    emit('input', { source: rpc ? 'rpc' : 'interactive', text: 'private prompt' });
    emit('before_agent_start');
    emit('agent_start');
  }
  function end() {
    const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'private reply' }] };
    emit('turn_end', { outcome: 'completed', message, toolResults: [] });
    emit('agent_end', { messages: [message] });
    emit('agent_before_settle', { outcome: 'completed', continue: false, context: { pendingMessages: [] } });
  }
  return { session, pi, start, end, emit, calls, controller, ctx };
}

for (const rpc of [true, false]) {
  const prefix = rpc ? 'Pi Web' : 'Pi';
  test(`${prefix}: latest name, one notification after multiple steps`, async () => {
    const { start, end, session, emit, calls } = fixture(rpc);
    start();
    emit('tool_execution_start', { toolCallId: 'a' });
    emit('tool_execution_end', { toolCallId: 'a', isError: false });
    end();
    emit('agent_start');
    end();
    assert.equal(calls.length, 0);
    session.name = 'YUE-SWARM';
    await Promise.all([emit('agent_settled'), emit('agent_settled')]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1][2], `${prefix} · YUE-SWARM`);
  });

  test(`${prefix}: argv isolation, limits and metadata-only fallbacks`, async () => {
    const { start, end, session, pi, emit, calls } = fixture(rpc);
    const quoted = `"O'Reilly"; $(echo test)`;
    const script = rpc ? web.NOTIFICATION_SCRIPT : terminal.SCRIPT;
    assert.match(script, /item 1 of argv/);
    async function check(expected) {
      start(); end(); await emit('agent_settled');
      assert.equal(calls.length, 1);
      const [file, args, options] = calls.pop();
      assert.equal(file, '/usr/bin/osascript');
      assert.equal(options.shell, false);
      assert.deepEqual(args, ['-e', script, expected ? `${prefix} · ${expected}` : prefix]);
    }
    session.name = ` \n${quoted}\r\n\0\u202e\u2066\u2028 完成 `;
    await check(`${quoted} 完成`);
    session.name = '🌙'.repeat(60);
    await check('🌙'.repeat(48));
    session.name = '\u202e\t';
    session.managerName = '管理器';
    await check('管理器');
    pi.getSessionName = () => { throw Error('unavailable'); };
    session.managerName = undefined;
    await check('12345678');
    session.id = undefined;
    await check('');
  });

  test(`${prefix}: abort before settlement suppresses notification`, async () => {
    const { start, end, controller, emit, calls } = fixture(rpc);
    start(); end(); controller.abort();
    await emit('agent_settled');
    assert.equal(calls.length, 0);
  });
}

test('Web TUI requires managed role, RPC input and explicit non-aborted settlement', async () => {
  for (const [role, aborted, count] of [['prod', false, 1], ['staging', false, 1], ['prod', true, 0], ['prod', undefined, 0], ['', false, 0]]) {
    const { start, end, emit, calls } = fixture(true, 'tui', role);
    start(); end(); await emit('agent_settled', { aborted });
    assert.equal(calls.length, count);
    emit('input', { source: 'interactive', text: 'not web' });
    emit('agent_start'); end(); await emit('agent_settled', { aborted: false });
    assert.equal(calls.length, count);
  }
});

// SDK 1.10 extension events only: no session-level auto_retry_* or willRetry.
const error = { role: 'assistant', stopReason: 'error', content: [], errorMessage: '请求受限' };
const answer = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };
const omitted = { sourceEntry: { type: 'message', id: 'first', message: error }, messages: [] };
const completed = { outcome: 'completed', continue: false, context: { pendingMessages: [] } };

function retryFixture() {
  const f = fixture(true, 'tui', 'staging');
  let messages = [];
  function append(message) {
    f.emit('message_end', { message });
    messages.push(message);
  }
  f.start();
  append({ role: 'user' });
  function loop(message, id = 'first', contextEntries = [], queuedUsers = 0) {
    if (!f.ctx.signal) {
      f.ctx.signal = new AbortController().signal;
      f.emit('agent_start');
    }
    for (let i = 0; i < queuedUsers; i++) append({ role: 'user' });
    const outcome = message.stopReason === 'error' ? 'error' : 'completed';
    append(message);
    f.emit('turn_end', { message, outcome, messageEntryId: id, toolResults: [], context: { contextEntries } });
    f.emit('agent_end', { messages });
    messages = [];
    f.ctx.signal = undefined;
  }
  return { ...f, loop, append };
}

test('Web: omitted empty error → fresh loop → notify once at final settlement', async () => {
  const { loop, emit, calls, session } = retryFixture();
  loop(error);
  loop(answer, 'second', [omitted]);
  emit('agent_before_settle', completed);
  assert.equal(calls.length, 0);
  session.name = '重试';
  await Promise.all([emit('agent_settled', { aborted: false }), emit('agent_settled', { aborted: false })]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ['-e', web.NOTIFICATION_SCRIPT, 'Pi Web · 重试']);
  assert.match(web.NOTIFICATION_SCRIPT, /display notification "任务已完成"/);
});

test('Web: only delivered RPC queue inputs can update the same task during backoff', async () => {
  for (const [behavior, users, expected] of [
    ['steer', 1, 1], ['steer', 0, 0], ['steer', 2, 0], ['followUp', 1, 1], ['followUp', 0, 0], ['followUp', 2, 0], [undefined, 1, 0],
  ]) {
    const { loop, emit, calls } = retryFixture();
    loop(error);
    if (behavior) emit('input', { source: 'rpc', text: 'update', streamingBehavior: behavior });
    loop(answer, 'second', [omitted], users);
    emit('agent_before_settle', completed);
    await emit('agent_settled', { aborted: false });
    assert.equal(calls.length, expected, `${behavior} → ${users} user messages`);
  }
});

test('Web: each retry must omit its own preceding failure', async () => {
  const second = { ...omitted, sourceEntry: { ...omitted.sourceEntry, id: 'second' } };
  for (const entries of [[omitted, second], [omitted]]) {
    const { loop, emit, calls } = retryFixture();
    loop(error);
    loop(error, 'second', [omitted]);
    loop(answer, 'third', entries);
    emit('agent_before_settle', completed);
    await emit('agent_settled', { aborted: false });
    assert.equal(calls.length, entries.includes(second) ? 1 : 0);
  }
});

test('Web: completed toolUse before an empty error is not partial output from the failed turn', async () => {
  for (const isError of [false, true]) {
    const { append, loop, emit, calls } = retryFixture();
    const message = { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'a' }] };
    const result = { role: 'toolResult', toolCallId: 'a', isError };
    emit('message_update', { message });
    append(message);
    emit('tool_execution_start', { toolCallId: 'a' });
    emit('tool_execution_end', { toolCallId: 'a', isError });
    append(result);
    emit('turn_end', { message, outcome: 'completed', messageEntryId: 'tool', toolResults: [result] });
    loop(error);
    loop(answer, 'second', [omitted]);
    emit('agent_before_settle', completed);
    await emit('agent_settled', { aborted: false });
    assert.equal(calls.length, isError ? 0 : 1);
  }
});

test('Web: cancellation during backoff or exhausted retry never notifies', async () => {
  for (const aborted of [true, false]) {
    const { loop, emit, calls } = retryFixture();
    loop(error);
    if (!aborted) {
      loop(error, 'second', [omitted]);
      emit('agent_before_settle', { ...completed, outcome: 'error' });
    }
    await emit('agent_settled', { aborted });
    assert.equal(calls.length, 0);
  }
});

test('Web: later success cannot erase partial output, tool issues or uncertain recovery', async () => {
  for (const scenario of ['partial', 'streamed', 'open tool', 'old abort', 'overlap',
    'no entry', 'not omitted', 'no boundary', 'pending', 'length', 'aborted']) {
    const { loop, emit, calls, controller } = retryFixture();
    if (scenario === 'streamed') emit('message_update', { message: answer });
    if (scenario === 'open tool') emit('tool_execution_start', { toolCallId: 'a' });
    loop(scenario === 'partial' ? { ...error, content: answer.content } : error);
    if (scenario === 'old abort') controller.abort();
    if (scenario === 'overlap') emit('input', { source: 'rpc', text: 'another task' });
    const entries = scenario === 'no entry' ? [] : scenario === 'not omitted' ? [{ ...omitted, messages: [error] }] : [omitted];
    loop(scenario === 'length' ? { ...answer, stopReason: 'length' } : answer, 'second', entries);
    if (scenario !== 'no boundary') emit('agent_before_settle', scenario === 'pending'
      ? { ...completed, context: { pendingMessages: [{}] } } : completed);
    await emit('agent_settled', { aborted: scenario === 'aborted' });
    assert.equal(calls.length, 0, scenario);
  }
});

test('Web: a non-plain steer must also be delivered before announcing completion', async () => {
  for (const text of ['', '/change', '!change']) {
    for (const users of [0, 1]) {
      const { loop, emit, calls } = retryFixture();
      loop(error);
      emit('input', { source: 'rpc', text, streamingBehavior: 'steer' });
      loop(answer, 'second', [omitted], users);
      emit('agent_before_settle', completed);
      await emit('agent_settled', { aborted: false });
      assert.equal(calls.length, users);
    }
  }
});

test('Web: one top-level idle acknowledgement, not an SDK settlement or a stale event, releases a notice', async () => {
  const events = new EventEmitter();
  events.on('pi-web/v1/task-idle-probe', ack => ack());
  const { start, end, emit, session, calls } = fixture(true, 'tui', 'prod', events);
  const idle = (sessionId = session.id) => events.emit('pi-web/v1/task-idle', { sessionId });
  start(); end(); idle();
  await emit('agent_settled', { aborted: false });
  idle('unrelated');
  assert.equal(calls.length, 0);
  idle(); idle();
  assert.equal(calls.length, 1);
  start(); end(); await emit('agent_settled', { aborted: false });
  emit('session_shutdown'); idle();
  assert.equal(calls.length, 1);
});

test('Web: an unstarted preflight does not poison the next RPC input, and a child cannot notify independently', async () => {
  for (const customType of [undefined, 'pi-web:subagent', 'pi-web:side']) {
    const { start, end, emit, ctx, calls } = fixture(true, 'tui', 'prod');
    ctx.sessionManager.getEntries = () => [{ type: 'custom', customType }];
    emit('session_start');
    emit('input', { source: 'rpc', text: 'handled upstream' });
    start(); end(); await emit('agent_settled', { aborted: false });
    assert.equal(calls.length, customType ? 0 : 1);
  }
});

test('Web: a later complete tool batch can recover, not a sibling, missing result or final error', async () => {
  for (const scenario of ['later', 'same batch', 'missing', 'final error', 'abort', 'long']) {
    const { append, emit, loop, calls } = retryFixture();
    const all = [];
    function batch(results) {
      const message = { role: 'assistant', stopReason: 'toolUse', content: results.map((_, i) => ({ type: 'toolCall', id: `call-${i}` })) };
      append(message);
      const toolResults = [];
      for (const [i, isError] of results.entries()) {
        const toolCallId = `call-${i}`;
        emit('tool_execution_start', { toolCallId });
        if (isError === null) continue;
        const result = { role: 'toolResult', toolCallId, isError };
        emit('tool_execution_end', { toolCallId, isError });
        append(result);
        toolResults.push(result);
      }
      emit('turn_end', { message, outcome: 'completed', messageEntryId: `tool-${all.length}`, toolResults });
      all.push(message);
    }
    batch(scenario === 'same batch' ? [true, false] : [scenario === 'missing' ? null : true]);
    if (scenario !== 'same batch') batch([false]);
    if (scenario === 'long') for (let i = 0; i < 300; i++) batch([false]);
    loop(scenario === 'final error' ? error : answer);
    emit('agent_before_settle', completed);
    await emit('agent_settled', { aborted: scenario === 'abort' });
    assert.equal(calls.length, ['later', 'long'].includes(scenario) ? 1 : 0, scenario);
  }
});
