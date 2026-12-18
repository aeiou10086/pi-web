// Pi Web (Pi SDK 0.87.1 RPC or 1.10 managed Web TUI). Submission does not guarantee visibility.
import { spawn as nodeSpawn } from 'node:child_process';

export const NOTIFICATION_SCRIPT = `on run argv
  display notification "任务已完成" with title (item 1 of argv)
end run`;

// Keep this helper local so each extension can be distributed on its own.
function sessionTitle(pi, ctx) {
  function label(read, limit) {
    try {
      const value = read();
      if (typeof value !== 'string') return '';
      const clean = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
      return Array.from(clean).slice(0, limit).join('').trim();
    } catch { return ''; }
  }
  const name = label(() => pi.getSessionName?.(), 48) ||
    label(() => ctx.sessionManager?.getSessionName?.(), 48) ||
    label(() => ctx.sessionManager?.getSessionId?.(), 8);
  return name ? `Pi Web · ${name}` : 'Pi Web';
}
const SUBMISSION_STATES = new Set(['submitted', 'submission-unknown', 'unsupported-platform']);

// No shell, prompt, reply, captured output or retry.
// Dependencies are injectable so sandbox tests never call a real native sender.
export function createNativeSender(options = {}) {
  const platform = options.platform ?? process.platform;
  const spawn = options.spawn ?? nodeSpawn;
  const schedule = options.setTimeout ?? globalThis.setTimeout;
  const unschedule = options.clearTimeout ?? globalThis.clearTimeout;
  return async function send({ title = 'Pi Web' } = {}) {
    if (platform !== 'darwin') return 'unsupported-platform';
    return new Promise(resolve => {
      let done = false;
      let timer;
      const finish = status => {
        if (done) return;
        done = true;
        if (timer !== undefined) unschedule(timer);
        resolve(status);
      };
      let child;
      try {
        child = spawn('/usr/bin/osascript', ['-e', NOTIFICATION_SCRIPT, title], {
          shell: false, env: {}, stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL',
        });
        child.once('error', () => finish('submission-unknown'));
        child.once('close', code => finish(code === 0 ? 'submitted' : 'submission-unknown'));
        timer = schedule(() => {
          if (done) return;
          try { child.kill('SIGKILL'); } catch { /* Never expose process errors. */ }
          finish('submission-unknown');
        }, 3500);
      } catch {
        finish('submission-unknown');
      }
    });
  };
}

export function createWebNotifier(pi, options = {}) {
  const send = options.send ?? createNativeSender();
  // Pi Web now exposes the TUI extension API, but user input still has
  // source "rpc". Never treat a terminal TUI alone as a Web session.
  const role = options.role ?? process.env.PIWEB_ROLE;
  const managed = role === 'prod' || role === 'staging';
  let enabled = true;
  let task;
  let attempts = 0;
  let lastSubmission = 'none';

  function dispose(t) {
    for (const [signal, handler] of t.signals) {
      try { signal.removeEventListener('abort', handler); } catch { /* fail closed below */ }
    }
    t.signals.clear();
    t.tools.clear();
  }
  function invalidate() {
    if (task) dispose(task);
    task = undefined;
  }
  function captureSignal(t, ctx) {
    try {
      const signal = ctx.signal;
      if (signal === undefined) return;
      if (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
        t.unsafe = true;
        return;
      }
      if (signal.aborted) t.cancelled = true;
      if (t.signals.has(signal)) return;
      // Bound retained cancellation listeners across low-level continuations.
      if (t.signals.size >= 64) { t.unsafe = true; return; }
      const handler = () => { t.cancelled = true; };
      signal.addEventListener('abort', handler, { once: true });
      t.signals.set(signal, handler);
      if (signal.aborted) t.cancelled = true;
    } catch { t.unsafe = true; }
  }
  function isWeb(ctx) {
    try { return ctx.mode === 'rpc' || (managed && ctx.mode === 'tui'); } catch { return false; }
  }

  // Retain only sticky failure/eligibility flags and bounded tool IDs, never
  // input, reply, tool arguments/results, or session history. IDs are needed
  // to distinguish parallel tools and detect a missing completion.
  function toolId(t, value) {
    if (typeof value !== 'string' || !value || value.length > 256) {
      t.unsafe = true;
      return undefined;
    }
    if (!t.tools.has(value)) {
      if (t.tools.size >= 256) { t.unsafe = true; return undefined; }
      t.tools.set(value, false);
    }
    return value;
  }
  function finishTool(t, id, isError) {
    if (isError === true) t.failed = true;
    else if (isError !== false) t.unsafe = true;
    // A result without an observed call/start is not proof of completion.
    if (typeof id !== 'string' || !t.tools.has(id)) { t.unsafe = true; return; }
    t.tools.set(id, true);
  }
  function observeMessage(t, message) {
    if (message?.role === 'assistant') {
      if (message.stopReason === 'aborted' || message.stopReason === 'error') t.failed = true;
      if (Array.isArray(message.content)) {
        const seen = new Set();
        for (const block of message.content) {
          if (block?.type !== 'toolCall') continue;
          const id = toolId(t, block.id);
          if (id !== undefined && seen.has(id)) t.unsafe = true;
          seen.add(id);
        }
      }
    } else if (message?.role === 'toolResult') {
      finishTool(t, message.toolCallId, message.isError);
    }
  }
  function observeOutcome(t, outcome) {
    if (outcome === 'aborted' || outcome === 'error') t.failed = true;
  }
  pi.on('message_end', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    try { observeMessage(task, event.message); } catch { task.unsafe = true; }
  });
  pi.on('tool_execution_start', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    const id = toolId(task, event.toolCallId);
    if (id !== undefined && task.tools.get(id) === true) task.unsafe = true;
  });
  pi.on('tool_execution_end', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    finishTool(task, event.toolCallId, event.isError);
  });
  pi.on('turn_end', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    try {
      observeOutcome(task, event.outcome);
      observeMessage(task, event.message);
      if (Array.isArray(event.toolResults)) {
        for (const result of event.toolResults) observeMessage(task, result);
      }
    } catch { task.unsafe = true; }
  });

  pi.on('input', (event, ctx) => {
    if (!enabled || !isWeb(ctx) || event.source !== 'rpc') return;
    // Do not retain input, images, history, tool data or any credential.
    if (typeof event.text !== 'string') return;
    const text = event.text.trim();
    if (!text || text.startsWith('/') || text.startsWith('!')) return;
    if (task) {
      // Steering is an update, not a second completed user task.
      // Queued/overlapping distinct tasks lack a reliable task correlation ID
      // in this contract: suppress rather than merge them into one success.
      if (event.streamingBehavior !== 'steer') task.unsafe = true;
      captureSignal(task, ctx);
      return;
    }
    if (event.streamingBehavior !== undefined) return;
    // First input may occur during prompt preflight. Do not assume isIdle=true.
    task = { started: false, ended: false, boundaryOK: false, cancelled: false, failed: false, unsafe: false, signals: new Map(), tools: new Map() };
    captureSignal(task, ctx);
  });

  pi.on('agent_start', (_event, ctx) => {
    if (!task) return;
    if (!isWeb(ctx)) { invalidate(); return; }
    task.started = true;
    task.ended = false;
    task.boundaryOK = false;
    captureSignal(task, ctx);
  });
  pi.on('agent_end', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    task.ended = false;
    if (!Array.isArray(event.messages)) return;
    try {
      for (const message of event.messages) observeMessage(task, message);
      const last = event.messages.at(-1);
      task.ended = last?.role === 'assistant' && last.stopReason === 'stop' &&
        Array.isArray(last.content) &&
        last.content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) &&
        !last.content.some(block => block?.type === 'toolCall');
    } catch { task.unsafe = true; }
  });
  pi.on('agent_before_settle', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    // 0.87.1 settled has no outcome/aborted field. Combine final boundary
    // metadata with captured signals and the latest low-level final message.
    observeOutcome(task, event.outcome);
    task.boundaryOK = event.outcome === 'completed' && event.continue === false &&
      Array.isArray(event.context?.pendingMessages) && event.context.pendingMessages.length === 0;
  });
  pi.on('agent_settled', async (event, ctx) => {
    if (!task) return;
    const t = task;
    task = undefined; // Consume synchronously before checks/await: no retries.
    let eligible = false;
    try {
      captureSignal(t, ctx);
      eligible = enabled && isWeb(ctx) && (event.aborted === false ||
        (ctx.mode === 'rpc' && event.aborted === undefined)) && t.started && t.ended && t.boundaryOK &&
        !t.cancelled && !t.failed && !t.unsafe && t.signals.size > 0 &&
        [...t.tools.values()].every(completed => completed === true) &&
        [...t.signals.keys()].every(signal => signal.aborted === false) &&
        ctx.isIdle() === true && ctx.hasPendingMessages() === false;
    } catch { eligible = false; }
    dispose(t);
    if (!eligible) return;
    attempts++;
    try {
      const status = await send({ title: sessionTitle(pi, ctx) });
      lastSubmission = SUBMISSION_STATES.has(status) ? status : 'submission-unknown';
    } catch { lastSubmission = 'submission-unknown'; }
  });
  for (const name of ['session_start', 'session_before_switch', 'session_before_fork', 'session_before_tree', 'session_tree', 'session_shutdown']) {
    pi.on(name, invalidate);
  }
  return {
    setEnabled(value) { enabled = value === true; invalidate(); },
    getStatus() { return { enabled, armed: Boolean(task), attempts, lastSubmission }; },
  };
}

export default function piWebNotify(pi) {
  return createWebNotifier(pi);
}
