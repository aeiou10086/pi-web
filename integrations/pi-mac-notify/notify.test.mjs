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
  const notifier = rpc
    ? web.createWebNotifier(pi, { role, send: web.createNativeSender(fake) })
    : terminal.install(pi, { platform: 'darwin', send: terminal.createNativeSender(fake) });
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
  return { session, pi, start, end, emit, calls, controller, ctx, notifier };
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

function retryFixture(events) {
  const f = fixture(true, 'tui', 'staging', events);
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

function hostedFixture(retry = false) {
  const events = new EventEmitter();
  events.on('pi-web/v1/task-idle-probe', ack => ack());
  const f = retry ? retryFixture(events) : fixture(true, 'tui', 'staging', events);
  const idle = (event = { sessionId: f.session.id }) => events.emit('pi-web/v1/task-idle', event);
  return { ...f, events, idle };
}

test('Web hosted: names set or changed after settlement are read live on legacy idle', async () => {
  for (const source of ['pi', 'ctx']) {
    for (const initial of [undefined, '结算时旧名']) {
      const f = hostedFixture();
      let reads = 0;
      f.pi.getSessionName = () => {
        if (source !== 'pi') return undefined;
        reads++;
        return f.session.name;
      };
      f.ctx.sessionManager.getSessionName = () => { reads++; return f.session.managerName; };
      f.session.name = f.session.managerName = initial;
      f.start(); f.end();
      await f.emit('agent_settled', { aborted: false });
      assert.equal(reads, 0, 'hosted settlement must not snapshot the title');
      assert.equal(f.calls.length, 0);
      f.session.name = f.session.managerName = '最终会话名称';
      f.idle(); f.idle();
      assert.equal(reads, 1, `${source}: ${initial}`);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0][1], ['-e', web.NOTIFICATION_SCRIPT, 'Pi Web · 最终会话名称']);
    }
  }
});

test('Web hosted: sidebar display titles identify unnamed sessions without reviving old names', async () => {
  for (const [displayTitle, expected] of [
    ['准备职业面试', '准备职业面试'],
    ['/skill:review diff', '/skill:review diff'],
    ['中文🌙'.repeat(20), '中文🌙'.repeat(16)],
    [` \n中文 "O'Reilly"\0\u202e 标题 `, `中文 "O'Reilly" 标题`],
    [undefined, '12345678'], ['', '12345678'],
  ]) {
    const f = hostedFixture();
    f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
    let reads = 0;
    f.pi.getSessionName = f.ctx.sessionManager.getSessionName = () => { reads++; return '不应复用旧名'; };
    f.ctx.sessionManager.getEntries = () => { throw Error('plugin must not read transcript'); };
    const event = { sessionId: f.session.id, sessionName: '旧名', displayTitle };
    f.idle(event); f.idle(event);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0][1], ['-e', web.NOTIFICATION_SCRIPT, `Pi Web · ${expected}`]);
  }
});

test('Web hosted: only a matching own displayTitle is authoritative', async () => {
  const f = hostedFixture();
  f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
  let reads = 0;
  f.idle({ sessionId: 'other-session', get displayTitle() { reads++; throw Error('wrong session'); } });
  assert.equal(reads, 0);
  assert.equal(f.calls.length, 0);
  f.session.name = '当前名字';
  f.idle(Object.assign(Object.create({ displayTitle: '伪造继承标题' }), { sessionId: f.session.id }));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][1][2], 'Pi Web · 当前名字');
});

test('Web hosted: display titles do not announce stopped, disabled or unarmed tasks', async () => {
  for (const scenario of ['unarmed', 'stopped', 'shutdown', 'disabled']) {
    const f = hostedFixture();
    if (scenario !== 'unarmed') {
      f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
      if (scenario === 'stopped') f.events.emit('pi-web/v1/task-stop');
      else if (scenario === 'disabled') f.notifier.setEnabled(false);
      else f.emit('session_shutdown');
    }
    f.idle({ sessionId: f.session.id, displayTitle: '不应补发' });
    assert.equal(f.calls.length, 0, scenario);
  }
});

test('Web hosted: authoritative host name bypasses stale or throwing SDK getters', async () => {
  for (const throws of [false, true]) {
    const f = hostedFixture();
    let reads = 0;
    const stale = () => {
      reads++;
      if (throws) throw Error('stale context');
      return 'SDK旧名';
    };
    f.pi.getSessionName = f.ctx.sessionManager.getSessionName = stale;
    f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
    f.idle({ sessionId: f.session.id, sessionName: '宿主最新名' });
    assert.equal(reads, 0);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0][1], ['-e', web.NOTIFICATION_SCRIPT, 'Pi Web · 宿主最新名']);
  }
});

test('Web hosted: own cleared host name falls back to ID, never a stale SDK name', async () => {
  for (const sessionName of [undefined, '', '\t\u202e\u2066']) {
    const f = hostedFixture();
    f.session.name = 'PI旧名';
    f.session.managerName = 'CTX旧名';
    f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
    let reads = 0;
    f.pi.getSessionName = f.ctx.sessionManager.getSessionName = () => { reads++; return '不许复用'; };
    // Own undefined is meaningful; do not infer authority from truthiness.
    const event = Object.assign(Object.create(null), { sessionId: f.session.id, sessionName });
    f.idle(event); f.idle(event);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][1][2], 'Pi Web · 12345678');
  }
});

test('Web hosted: inherited host name is not authoritative', async () => {
  const f = hostedFixture();
  f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
  f.session.name = '当前SDK名';
  f.idle(Object.assign(Object.create({ sessionName: '非自有旧名' }), { sessionId: f.session.id }));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][1][2], 'Pi Web · 当前SDK名');
});

test('Web hosted: legacy idle getter failures use current manager name or metadata fallbacks', async () => {
  for (const [managerName, idThrows, expected] of [['当前管理器名', false, 'Pi Web · 当前管理器名'],
    [undefined, false, 'Pi Web · 12345678'], [undefined, true, 'Pi Web']]) {
    const f = hostedFixture();
    f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
    f.pi.getSessionName = () => { throw Error('unavailable'); };
    f.ctx.sessionManager.getSessionName = () => {
      if (managerName === undefined) throw Error('context unavailable');
      return managerName;
    };
    if (idThrows) f.ctx.sessionManager.getSessionId = () => { throw Error('ID unavailable'); };
    f.idle(); f.idle();
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0][1], ['-e', web.NOTIFICATION_SCRIPT, expected]);
  }
});

test('Web hosted: wrong ID neither reads host name nor consumes the pending notice', async () => {
  const f = hostedFixture();
  f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
  let reads = 0;
  f.idle({ sessionId: 'unrelated', get sessionName() { reads++; throw Error('must not read'); } });
  assert.equal(reads, 0);
  assert.equal(f.calls.length, 0);
  const event = { sessionId: f.session.id, sessionName: '匹配的最终名' };
  f.idle(event); f.idle(event);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][1][2], 'Pi Web · 匹配的最终名');
});

test('Web hosted: consume synchronously before a reentrant name getter and native submission', async () => {
  for (const host of [false, true]) {
    const f = hostedFixture();
    f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
    let reads = 0;
    const name = () => { reads++; f.idle(); return '仅通知一次'; };
    f.pi.getSessionName = name;
    const event = { sessionId: f.session.id };
    if (host) Object.defineProperty(event, 'sessionName', { get: name });
    f.idle(event); f.idle(event);
    assert.equal(reads, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0][1][2], 'Pi Web · 仅通知一次');
  }
});

test('Web hosted: final names preserve Chinese and quotes, sanitize controls and cap Unicode code points', async () => {
  const quoted = `中文 "O'Reilly"; $(echo test)`;
  for (const host of [false, true]) {
    for (const [name, expected] of [
      [` \n${quoted}\r\n\0\u202e\u2066\u2028 完成 `, `${quoted} 完成`],
      ['中文🌙'.repeat(20), '中文🌙'.repeat(16)],
    ]) {
      const f = hostedFixture();
      f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
      f.session.name = name;
      f.idle(host ? { sessionId: f.session.id, sessionName: name } : undefined);
      assert.equal(f.calls.length, 1);
      const [file, args, options] = f.calls[0];
      assert.equal(file, '/usr/bin/osascript');
      assert.deepEqual(args, ['-e', web.NOTIFICATION_SCRIPT, `Pi Web · ${expected}`]);
      assert.equal(options.shell, false);
      assert.match(args[1], /display notification "任务已完成"/);
      assert.doesNotMatch(args[1], /private prompt|private reply|O'Reilly/);
      if (name.startsWith('中文🌙')) assert.equal(Array.from(expected).length, 48);
    }
  }
});

test('Web hosted: stop, session replacement and reload still discard waiting notifications', async () => {
  for (const reason of ['task-stop', 'session_before_switch', 'session_before_fork', 'session_before_tree',
    'session_tree', 'session_start', 'session_shutdown']) {
    const f = hostedFixture();
    f.start(); f.end(); await f.emit('agent_settled', { aborted: false });
    if (reason === 'task-stop') f.events.emit('pi-web/v1/task-stop');
    else f.emit(reason, { reason: 'reload' });
    f.idle({ sessionId: f.session.id, sessionName: '不补发' });
    assert.equal(f.calls.length, 0, reason);
  }
});

test('Web hosted: waiting for child completion and a parent summary uses the latest final idle name', async () => {
  for (const host of [false, true]) {
    const f = hostedFixture(true);
    f.loop(answer);
    f.emit('agent_before_settle', completed);
    await f.emit('agent_settled', { aborted: false });
    assert.equal(f.calls.length, 0, 'parent settled while child work remains');
    f.session.name = '等待子任务时改名';
    // No input event: inherit only the same waiting parent ID, as before.
    f.ctx.signal = new AbortController().signal;
    f.emit('agent_start');
    f.idle({ sessionId: f.session.id, sessionName: '汇总还未结束' });
    assert.equal(f.calls.length, 0);
    f.append({ role: 'custom', customType: 'pi-web:subagent-notification',
      details: { kind: 'pi-web-subagent', sessionId: 'child-session', status: 'completed' } });
    f.loop(answer, 'summary');
    f.emit('agent_before_settle', completed);
    await f.emit('agent_settled', { aborted: false });
    f.session.name = '后台任务结束后的最终名';
    assert.equal(f.calls.length, 0, 'summary settlement still requires final host idle');
    const event = { sessionId: f.session.id };
    if (host) {
      f.session.name = f.session.managerName = 'SDK缓存旧名';
      event.sessionName = '后台任务结束后的最终名';
    }
    f.idle(event); f.idle(event);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0][1], ['-e', web.NOTIFICATION_SCRIPT, 'Pi Web · 后台任务结束后的最终名']);
  }
});

test('Web hosted: a resumed parent still requires matching ID and a successful child report', async () => {
  for (const scenario of ['wrong ID', 'missing report', 'failed', 'cancelled', 'unknown']) {
    const f = hostedFixture(true);
    f.loop(answer); f.emit('agent_before_settle', completed);
    await f.emit('agent_settled', { aborted: false });
    if (scenario === 'wrong ID') f.session.id = 'another-parent';
    f.ctx.signal = new AbortController().signal;
    f.emit('agent_start');
    if (scenario !== 'missing report') f.append({ role: 'custom', customType: 'pi-web:subagent-notification',
      details: { kind: 'pi-web-subagent', sessionId: 'child-session',
        status: scenario === 'wrong ID' ? 'completed' : scenario } });
    f.loop(answer, 'summary'); f.emit('agent_before_settle', completed);
    await f.emit('agent_settled', { aborted: false });
    f.idle({ sessionId: f.session.id, sessionName: '不应通知' });
    assert.equal(f.calls.length, 0, scenario);
  }
});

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
