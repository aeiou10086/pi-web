// Pi Web (Pi SDK 0.87.1 RPC or 1.10 managed Web TUI). Submission does not guarantee visibility.
import { spawn as nodeSpawn } from 'node:child_process';

export const NOTIFICATION_SCRIPT = `on run argv
  display notification "任务已完成" with title (item 1 of argv)
end run`;

// Keep this helper local so each extension can be distributed on its own.
function sessionTitle(pi, ctx, event) {
  function label(read, limit) {
    try {
      const value = read();
      if (typeof value !== 'string') return '';
      const clean = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
      return Array.from(clean).slice(0, limit).join('').trim();
    } catch { return ''; }
  }
  // The host's bounded sidebar title also covers an unnamed session's first
  // user message. A present-but-empty field must not revive an older title.
  const name = event && Object.prototype.hasOwnProperty.call(event, 'displayTitle')
    ? label(() => event.displayTitle, 48)
    : event && Object.prototype.hasOwnProperty.call(event, 'sessionName')
      ? label(() => event.sessionName, 48)
      : label(() => pi.getSessionName?.(), 48) ||
        label(() => ctx.sessionManager?.getSessionName?.(), 48);
  const suffix = name || label(() => ctx.sessionManager?.getSessionId?.(), 8);
  return suffix ? `Pi Web · ${suffix}` : 'Pi Web';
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
  let waiting;
  let hosted = false;
  let child = false;
  let attempts = 0;
  let lastSubmission = 'none';

  async function submit(title) {
    attempts++;
    try {
      const status = await send({ title });
      lastSubmission = SUBMISSION_STATES.has(status) ? status : 'submission-unknown';
    } catch { lastSubmission = 'submission-unknown'; }
  }

  // One bus per Web session. The wrapper withholds idle for children, side
  // chats, stopped parents and parents whose background work is not done.
  // Consume a matching success once, synchronously, before the native call.
  if (managed && pi.events?.on && pi.events?.emit) {
    pi.events.emit('pi-web/v1/task-idle-probe', () => { hosted = true; });
    if (hosted) pi.events.on('pi-web/v1/task-stop', invalidate);
    if (hosted) pi.events.on('pi-web/v1/task-idle', event => {
      if (!enabled || !waiting || waiting.id !== event?.sessionId) return;
      const { ctx } = waiting;
      waiting = undefined;
      return submit(sessionTitle(pi, ctx, event));
    });
  }

  function newTask(mode, needsReport = false) {
    return {
      mode, needsReport, attempt: undefined, pendingInputs: 0, boundaryOK: false,
      cancelled: false, failed: false, unsafe: false, signals: new Map(), tools: new Map(),
      toolFailure: false, batchFailure: false,
    };
  }
  function dispose(t) {
    for (const [signal, handler] of t.signals) {
      try { signal.removeEventListener('abort', handler); } catch { /* fail closed below */ }
    }
    t.signals.clear();
    t.tools.clear();
  }
  function invalidate() {
    waiting = undefined;
    if (task) dispose(task);
    task = undefined;
  }
  function captureSignal(t, ctx, required = false) {
    try {
      const signal = ctx.signal;
      if (signal === undefined) {
        if (required) t.unsafe = true;
        return;
      }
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

  // Retain only eligibility flags and bounded IDs, never input, replies,
  // tool arguments/results or session history. Tool IDs are needed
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
    if (isError === true) {
      if (t.mode === 'tui') t.batchFailure = true;
      else t.failed = true;
    }
    else if (isError !== false) t.unsafe = true;
    // A result without an observed call/start is not proof of completion.
    if (typeof id !== 'string' || !t.tools.has(id)) { t.unsafe = true; return; }
    t.tools.set(id, true);
  }
  function emptyError(message) {
    return message?.role === 'assistant' && message.stopReason === 'error' &&
      Array.isArray(message.content) && message.content.length === 0 &&
      (message.usage?.output === undefined || message.usage.output === 0);
  }
  function finalReply(message) {
    return message?.role === 'assistant' && message.stopReason === 'stop' &&
      Array.isArray(message.content) &&
      message.content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) &&
      !message.content.some(block => block?.type === 'toolCall');
  }
  function validEntryId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 256;
  }
  // SDK 1.10 exposes auto_retry_* and agent_end.willRetry to session listeners,
  // not extensions. Recovery keeps the failed message entry but projects it to
  // zero messages before continuing. A missing entry or a new loop isn't proof.
  function wasOmitted(context, id) {
    if (!Array.isArray(context?.contextEntries)) return false;
    const prior = context.contextEntries.findLast(entry => entry.sourceEntry.id === id);
    return prior?.sourceEntry.type === 'message' && Array.isArray(prior.messages) && prior.messages.length === 0;
  }
  function observeMessage(t, message) {
    if (message?.role === 'assistant') {
      // An empty error is provisional only until its turn and loop are checked.
      if (message.stopReason !== 'stop' && message.stopReason !== 'toolUse' && !emptyError(message)) t.failed = true;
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
  // A provider can drop partial content from its final error message.
  pi.on('message_update', () => {
    if (task?.attempt) task.attempt.streamed = true;
  });
  pi.on('message_end', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    try {
      const attempt = task.attempt;
      if (!attempt || attempt.closed || attempt.errorId) { task.unsafe = true; return; }
      if (event.message?.role === 'custom' && event.message.customType === 'pi-web:subagent-notification') {
        const report = event.message.details;
        if (report?.kind !== 'pi-web-subagent' || !validEntryId(report.sessionId) || report.status !== 'completed') {
          task.failed = true;
        } else task.needsReport = false;
      }
      if (event.message?.role === 'assistant') {
        if (attempt.messageReason !== undefined) task.unsafe = true;
        attempt.messageReason = event.message.stopReason;
        attempt.initialInput = false;
      } else if (event.message?.role === 'user' && task.mode === 'tui') {
        // Only the first loop has an original prompt. A continuation can
        // receive user messages only against previously observed RPC queue inputs.
        if (attempt.initialInput) attempt.initialInput = false;
        else if (task.pendingInputs > 0) task.pendingInputs--;
        else task.unsafe = true;
        attempt.users++;
      }
      observeMessage(task, event.message);
    } catch { task.unsafe = true; }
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
      const attempt = task.attempt;
      const { message, outcome, messageEntryId, toolResults } = event;
      if (!attempt || attempt.closed || attempt.errorId || message?.role !== 'assistant' || !Array.isArray(toolResults)) {
        task.unsafe = true;
        return;
      }
      const { previousErrorId, messageReason } = attempt;
      if (previousErrorId) {
        if (messageReason === undefined || !validEntryId(messageEntryId) || messageEntryId === previousErrorId ||
            !wasOmitted(event.context, previousErrorId)) task.unsafe = true;
        attempt.previousErrorId = undefined;
      }
      if (messageReason !== undefined && messageReason !== message.stopReason) task.unsafe = true;
      observeMessage(task, message);
      for (const result of toolResults) {
        if (result?.role !== 'toolResult') task.unsafe = true;
        else observeMessage(task, result);
      }
      if (task.mode === 'tui' && task.tools.size) {
        // Tool ids are local to one turn. A failed batch is recoverable only
        // after a later complete, successful tool batch, never a sibling or
        // a text-only reply. An unaccounted call always vetoes the task.
        if ([...task.tools.values()].some(done => !done)) task.unsafe = true;
        task.toolFailure = task.batchFailure;
        task.batchFailure = false;
        task.tools.clear();
      }
      if (outcome === 'error' && task.mode === 'tui' && messageReason === 'error' &&
          emptyError(message) && !attempt.streamed && toolResults.length === 0 && validEntryId(messageEntryId)) {
        attempt.errorId = messageEntryId;
      } else if (outcome !== 'completed' || message.stopReason === 'error') task.failed = true;
      attempt.turnReason = message.stopReason;
      attempt.messageReason = undefined;
      attempt.streamed = false;
    } catch { task.unsafe = true; }
  });

  pi.on('input', (event, ctx) => {
    if (!enabled || child || !isWeb(ctx)) return;
    waiting = undefined;
    // A handled or refused input can have no agent_start at all.
    if (task?.mode === 'tui' && !task.attempt && event.streamingBehavior === undefined) invalidate();
    const queued = event.streamingBehavior === 'steer' || (task?.mode === 'tui' && event.streamingBehavior === 'followUp');
    if (task && (event.source !== 'rpc' || !queued)) {
      task.unsafe = true;
      return;
    }
    if (event.source !== 'rpc') return;
    if (task) {
      // input precedes queue acceptance. Count deliveries, never prompt text.
      if (task.mode === 'tui') task.pendingInputs++;
      captureSignal(task, ctx);
      return;
    }
    // Do not retain input, images, history, tool data or any credential.
    if (typeof event.text !== 'string') return;
    const text = event.text.trim();
    if ((!text && !(ctx.mode === 'tui' && event.images?.length)) || text.startsWith('/') || text.startsWith('!')) return;
    if (event.streamingBehavior !== undefined) return;
    // First input may occur during prompt preflight. Do not assume isIdle=true.
    task = newTask(ctx.mode);
    captureSignal(task, ctx);
  });

  pi.on('agent_start', (_event, ctx) => {
    // The parent can be woken without an input event. Only inherit a still
    // unsent successful parent, and require a real child report in this run.
    if (!task && waiting) {
      const prior = waiting;
      waiting = undefined;
      if (ctx.mode === 'tui' && ctx.sessionManager?.getSessionId?.() === prior.id) task = newTask('tui', true);
    }
    if (!task) return;
    if (!isWeb(ctx) || task.mode !== ctx.mode) { invalidate(); return; }
    if (task.attempt && !task.attempt.closed) task.unsafe = true;
    task.attempt = {
      previousErrorId: task.attempt?.errorId, initialInput: !task.attempt && !task.needsReport, users: 0,
      closed: false, streamed: false,
    };
    task.boundaryOK = false;
    captureSignal(task, ctx, task.mode === 'tui');
  });
  pi.on('agent_end', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    const attempt = task.attempt;
    if (!attempt || attempt.closed || attempt.previousErrorId || attempt.messageReason !== undefined || !Array.isArray(event.messages)) {
      task.unsafe = true;
      return;
    }
    try {
      const last = event.messages.at(-1);
      let users = 0;
      for (const [index, message] of event.messages.entries()) {
        if (message?.role === 'user') users++;
        // SDK 1.10 repeats the whole loop here. Reapplying its tool results
        // would merge distinct turns and revive errors already recovered.
        if (task.mode !== 'tui') observeMessage(task, message);
        if (emptyError(message) && (index !== event.messages.length - 1 || !attempt.errorId)) task.failed = true;
      }
      if (task.mode === 'tui' && users !== attempt.users) task.unsafe = true;
      if (last?.role !== 'assistant' || last.stopReason !== attempt.turnReason) task.unsafe = true;
      attempt.closed = attempt.errorId ? emptyError(last) : finalReply(last);
      if (!attempt.closed) task.unsafe = true;
    } catch { task.unsafe = true; }
  });
  pi.on('agent_before_settle', (event, ctx) => {
    if (!task) return;
    captureSignal(task, ctx);
    // 0.87.1 settled has no outcome/aborted field. Combine final boundary
    // metadata with captured signals and the latest low-level final message.
    if (event.outcome !== 'completed' || !task.attempt?.closed || task.attempt.errorId) task.failed = true;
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
      eligible = enabled && isWeb(ctx) && t.mode === ctx.mode && (event.aborted === false ||
        (ctx.mode === 'rpc' && event.aborted === undefined)) && t.attempt?.closed && !t.attempt.errorId && t.boundaryOK &&
        !t.cancelled && !t.failed && !t.unsafe && !t.needsReport && !t.toolFailure && !t.batchFailure &&
        t.pendingInputs === 0 && t.signals.size > 0 &&
        [...t.tools.values()].every(completed => completed === true) &&
        [...t.signals.keys()].every(signal => signal.aborted === false) &&
        ctx.isIdle() === true && ctx.hasPendingMessages() === false;
    } catch { eligible = false; }
    dispose(t);
    if (!eligible) return;
    if (hosted && t.mode === 'tui') {
      const id = ctx.sessionManager?.getSessionId?.();
      // Keep the context, not a title snapshot: background work may outlive a rename.
      if (validEntryId(id)) waiting = { id, ctx };
      return;
    }
    await submit(sessionTitle(pi, ctx));
  });
  pi.on('session_start', (_event, ctx) => {
    invalidate();
    // Newly dispatched children may load user extensions without a Web bus.
    // Consult metadata only, once, not the transcript on every model turn.
    child = managed && ctx.mode === 'tui' && !hosted && Boolean(ctx.sessionManager?.getEntries?.().some(entry =>
      entry.type === 'custom' && ['pi-web:subagent', 'pi-web:side'].includes(entry.customType)));
  });
  for (const name of ['session_before_switch', 'session_before_fork', 'session_before_tree', 'session_tree', 'session_shutdown']) {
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
