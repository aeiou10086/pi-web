// Standalone terminal Pi 0.84.2 revision; load ONLY with --no-extensions -e.
// Ordinary typing/approval does not imply cancellation: NO terminal input listener.
// Uses captured live run/compaction signals + clean completion + final settlement.
// A key arriving after a successful run released its controller is not observable
// as a cancellation of that completed run. No arbitrary late-key guarantee.
// No prompt/history/arguments access, settings writes, upgrades or native trials.
import { execFile } from 'node:child_process';
import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

type Activity = {
  preflight: boolean; running: boolean; ends: number; clean: boolean; bad: boolean;
  signals: Set<AbortSignal>; tools: Set<string>; compactionPending: boolean;
};

export const SCRIPT = `on run argv
  display notification "任务已完成" with title (item 1 of argv)
end run`;

// Keep this helper local so each extension can be distributed on its own.
function sessionTitle(pi: ExtensionAPI, ctx: ExtensionContext) {
  function label(read: () => unknown, limit: number) {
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
  return name ? `Pi · ${name}` : 'Pi';
}

export function createNativeSender({ platform = process.platform, execute = execFile } = {}) {
  return ({ signal, title = 'Pi' }: { signal?: AbortSignal; title?: string } = {}) => {
    if (platform !== 'darwin') return Promise.resolve('unsupported');
    if (signal?.aborted) return Promise.resolve('not-started');
    return new Promise((resolve) => {
      let done = false;
      const finish = (error: unknown) => {
        if (done) return;
        done = true;
        resolve(error ? 'submission-unknown' : 'submitted');
      };
      try {
        execute('/usr/bin/osascript', ['-e', SCRIPT, title], {
          shell: false, cwd: '/', env: {} as NodeJS.ProcessEnv, windowsHide: true,
          timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 8192,
          encoding: 'utf8', signal,
        }, finish);
      } catch { finish(true); }
    });
  };
}

function badMessage(message: AgentEndEvent['messages'][number]) {
  if (!message || typeof message !== 'object') return true;
  if (message.role === 'assistant') {
    return !['stop', 'toolUse'].includes(message.stopReason) || !!message.errorMessage;
  }
  return message.role === 'toolResult' && message.isError !== false;
}
function cleanEnd(messages: AgentEndEvent['messages']) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.some(badMessage)) return false;
  const last = messages.at(-1);
  return last?.role === 'assistant' && last.stopReason === 'stop' &&
    Array.isArray(last.content) && !last.content.some(part => part?.type === 'toolCall') &&
    last.content.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim());
}

export function install(pi: ExtensionAPI, options: { platform?: string; send?: ReturnType<typeof createNativeSender> } = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return;
  const send = options.send ?? createNativeSender({ platform });
  let ready = false;
  let enabled = true;
  let activity: Activity | null = null;
  let loopActive = false;
  const inFlight = new Set<AbortController>();
  // Instance-only nonsensitive counts for controlled host validation, never persisted.
  const counts = { attempts: 0, submitted: 0, unknown: 0, notStarted: 0, pending: 0 };
  const supported = (ctx: ExtensionContext) => ready && enabled && ctx?.mode === 'tui';
  const capture = (signal: AbortSignal | undefined, required = false) => {
    if (!activity) return;
    if (signal === undefined && !required) return;
    if (typeof signal?.aborted !== 'boolean') { activity.bad = true; return; }
    activity.signals.add(signal);
    if (signal.aborted) activity.bad = true;
  };
  const observeSignal = (ctx: ExtensionContext, required = false) => {
    if (!activity) return;
    try { capture(ctx?.signal, required); } catch { activity.bad = true; }
  };
  const reset = () => {
    activity = null;
    loopActive = false;
    for (const controller of inFlight) controller.abort();
    inFlight.clear();
  };
  pi.on('session_start', (_event, ctx) => {
    reset();
    ready = enabled && ctx?.mode === 'tui';
  });
  pi.on('session_shutdown', () => { ready = false; reset(); });
  pi.on('session_before_switch', reset);
  pi.on('session_before_fork', reset);
  pi.on('session_before_tree', reset);
  pi.on('session_tree', reset);
  pi.registerCommand('task-notify-off', {
    description: 'Disable task notifications in this extension instance',
    handler: async () => { enabled = false; ready = false; reset(); },
  });
  pi.registerCommand('task-notify-status', {
    description: 'Show this instance\'s notification submission counts (no task content)',
    handler: async (_args, ctx) => {
      try {
        ctx.ui.notify(`Pi notify: attempts=${counts.attempts}, submitted=${counts.submitted}, unknown=${counts.unknown}, notStarted=${counts.notStarted}, pending=${counts.pending}`, 'info');
      } catch { /* diagnostics must not disrupt Pi */ }
    },
  });
  pi.on('input', (event, ctx) => {
    if (!supported(ctx) || event.source !== 'interactive') {
      if (activity) activity.bad = true;
      return;
    }
    if (activity) { observeSignal(ctx); return; }
    if (loopActive) return;
    // A session may reserve the run before input: do not require isIdle here.
    activity = { preflight: false, running: false, ends: 0, clean: false, bad: false,
      signals: new Set(), tools: new Set(), compactionPending: false };
    observeSignal(ctx);
  });
  pi.on('before_agent_start', (_event, ctx) => {
    if (!activity) return;
    if (!supported(ctx) || activity.running) activity.bad = true;
    activity.preflight = true;
    observeSignal(ctx);
  });
  pi.on('agent_start', (_event, ctx) => {
    const alreadyRunning = loopActive;
    loopActive = true;
    if (!activity) return;
    if (!supported(ctx) || !activity.preflight || activity.running || alreadyRunning || activity.tools.size) activity.bad = true;
    activity.running = true;
    activity.clean = false;
    // Actual 0.84.2 agent_start is inside an active run with a live signal.
    // Missing that signal fails closed, not a test-controlled coverage switch.
    observeSignal(ctx, true);
  });
  pi.on('message_end', (event, ctx) => {
    if (!activity) return;
    observeSignal(ctx);
    if (badMessage(event.message)) activity.bad = true;
  });
  pi.on('tool_execution_start', (event, ctx) => {
    if (!activity) return;
    observeSignal(ctx);
    if (!activity.running || typeof event.toolCallId !== 'string' || !event.toolCallId || activity.tools.has(event.toolCallId)) {
      activity.bad = true; return;
    }
    activity.tools.add(event.toolCallId);
  });
  pi.on('tool_execution_end', (event, ctx) => {
    if (!activity) return;
    observeSignal(ctx);
    if (event.isError !== false || !activity.tools.delete(event.toolCallId)) activity.bad = true;
  });
  pi.on('turn_end', (event, ctx) => {
    if (!activity) return;
    observeSignal(ctx);
    if (badMessage(event.message) || !Array.isArray(event.toolResults) || event.toolResults.some(result => result?.isError !== false)) activity.bad = true;
  });
  pi.on('session_before_compact', (event, ctx) => {
    if (!activity) return;
    if (!supported(ctx) || activity.compactionPending) activity.bad = true;
    activity.compactionPending = true;
    // Compaction has a distinct controller after the low-level agent releases its own.
    capture(event.signal, true);
    observeSignal(ctx);
  });
  pi.on('session_compact', (_event, ctx) => {
    if (!activity) return;
    if (!supported(ctx) || !activity.compactionPending) activity.bad = true;
    activity.compactionPending = false;
    observeSignal(ctx);
  });
  pi.on('agent_end', (event, ctx) => {
    const wasRunning = loopActive;
    loopActive = false;
    if (!activity) return;
    observeSignal(ctx);
    if (!supported(ctx) || !activity.running || !wasRunning) activity.bad = true;
    activity.running = false;
    activity.ends += 1;
    activity.clean = cleanEnd(event.messages);
    if (!Array.isArray(event.messages) || event.messages.some(badMessage)) activity.bad = true;
  });
  pi.on('agent_settled', (_event, ctx) => {
    observeSignal(ctx);
    const completed = activity;
    activity = null; // Consume before sending: errors/duplicates cannot cause retries.
    const wasRunning = loopActive;
    loopActive = false;
    if (!completed || !supported(ctx) || wasRunning || completed.running || !completed.preflight ||
        completed.ends === 0 || !completed.clean || completed.bad || completed.tools.size || completed.compactionPending ||
        [...completed.signals].some(signal => signal.aborted !== false)) return;
    try {
      if (ctx.isIdle() !== true || ctx.hasPendingMessages() !== false) return;
    } catch { return; }
    const controller = new AbortController();
    inFlight.add(controller);
    counts.attempts++;
    counts.pending++;
    const finish = () => { inFlight.delete(controller); counts.pending--; };
    try {
      Promise.resolve(send({ signal: controller.signal, title: sessionTitle(pi, ctx) })).then(outcome => {
        if (outcome === 'submitted') counts.submitted++;
        else if (outcome === 'not-started' || outcome === 'unsupported') counts.notStarted++;
        else counts.unknown++;
      }, () => { counts.unknown++; }).finally(finish);
    } catch { counts.unknown++; finish(); }
  });
}

export default function terminalTaskNotify(pi: ExtensionAPI) { install(pi); }
