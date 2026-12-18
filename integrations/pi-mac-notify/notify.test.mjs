import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as web from './web/notify.js';
import * as terminal from './terminal/pi-terminal-notify-0842-r2.ts';

// Exercise the actual sender argument builders, but never launch a process.
function fixture(rpc, mode, role) {
  const calls = [];
  const handlers = new Map();
  const controller = new AbortController();
  const session = { name: 'old', managerName: '', id: '12345678-abcd' };
  const pi = {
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
  return { session, pi, start, end, emit, calls, controller };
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
