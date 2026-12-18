// The server serializes admission in *arrival* order. Even fetches started in
// the same task can arrive in the opposite order. Keep one gate per turn.
export const PROMPT_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;
const STOP_UNCONFIRMED = "Stop not confirmed. Check the current turn before trying again.";
const PROBE_INTERVAL_MS = 250;

type Insert = {
  send: (signal: AbortSignal) => Promise<"accepted" | "rejected" | "unknown">;
  restore: () => void;
  finish: () => void;
};

export class PromptAdmission {
  // In-memory correlation only. A preflight wait is not an ACK and must
  // never be cancelled by a Stop belonging to a different submission.
  readonly requestId?: string;
  private cancelOriginal?: () => void;
  private accepted: boolean;
  private observed = false;
  private unknown = false;
  private closed = false;
  private stopped = false;
  // agent_end ends an attempt, not necessarily this admission. Only a retry
  // explicitly continues it; an unmarked next start gets its own controls.
  private attempt: "initial" | "started" | "ended" | "retry";
  private resumed = false;
  private waiting: Insert[] = [];
  private inserting?: AbortController;
  private stopController?: AbortController;
  private wakeStop?: () => void;

  // A resumed turn has no local original to wait for.
  constructor(cancelOriginal?: () => void) {
    if (cancelOriginal && typeof globalThis.crypto?.getRandomValues === "function") {
      this.requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    }
    this.cancelOriginal = cancelOriginal;
    this.accepted = !cancelOriginal;
    this.attempt = cancelOriginal ? "initial" : "started";
  }

  get preparing() { return !!this.cancelOriginal; }
  get awaitingAdmission() { return !this.closed && !this.accepted && !this.observed && !this.unknown; }
  get ended() { return this.closed; }
  get stopConfirmed() { return this.stopped; }
  get supersededByStart() {
    // The gap may have hidden auto_retry_start. A start beating the state
    // read must not replace an unresolved or uncertain gate with an open one.
    if (this.preparing || this.closed) return true;
    if (this.resumed && (!this.accepted || this.unknown || this.inserting || this.stopped || this.stopController)) return false;
    return this.attempt === "started" || this.attempt === "ended";
  }

  confirmStop() {
    // Stay blocked even if the retried attempt starts before agent_settled.
    this.stopped = true;
  }

  endAttempt() {
    this.resumed = false;
    this.attempt = "ended";
  }

  startAttempt(phase: "started" | "retry") {
    if (this.closed || this.preparing) return;
    this.resumed = false;
    this.attempt = phase;
    this.observeStart();
    void this.drain();
  }

  private withdrawPendingControls() {
    // Once posted, Stop may already have cleared the queue. Keep waiting for
    // its ACK and recalled text; only an unsent Stop loses its target here.
    if (this.wakeStop) this.stopController?.abort(new Error(STOP_UNCONFIRMED));
    this.restoreWaiting();
  }

  reconnect(streaming: boolean) {
    // The first handshake precedes dispatch. After dispatch even an original
    // awaiting its first start/ACK can have settled during a stream gap.
    if (this.preparing || this.closed) return;
    this.resumed = true;
    this.withdrawPendingControls();
    if (streaming && this.attempt === "ended") this.attempt = "started";
    if (streaming) this.observeStart();
  }

  restoreRetry(waiting: boolean) {
    // A snapshot can identify the next start as a continuation, never
    // acknowledge an original, drain inserts, or wake a pending Stop.
    if (this.closed || this.attempt === "initial") return;
    if (this.attempt === "ended") {
      if (!waiting) return;
      this.withdrawPendingControls();
    }
    this.attempt = waiting ? "retry" : "started";
  }

  dispatch() {
    this.cancelOriginal = undefined;
  }

  // A live turn is enough to target Stop, never to release inserts.
  private observeStart() {
    if (this.closed || this.preparing || this.attempt === "ended") return;
    this.observed = true;
    // An early HTTP ACK can put an insert in flight before agent_start.
    // Its own ACK, not this start, is what must release Stop then.
    if (!this.inserting) this.wakeStop?.();
  }

  accept() {
    if (this.closed || this.unknown) return;
    this.accepted = true;
    this.wakeStop?.();
    void this.drain();
  }

  unconfirmed() {
    this.unknown = true;
    this.restoreWaiting();
  }

  close() {
    this.closed = true;
    this.wakeStop?.();
    this.inserting?.abort();
    this.restoreWaiting();
    const cancel = this.cancelOriginal;
    this.cancelOriginal = undefined;
    cancel?.();
  }

  // A terminal SSE event can precede Stop's reply with the recalled queue.
  // Only supersession/teardown (or the deadline) abandons that reply too.
  dispose() {
    this.close();
    this.stopController?.abort();
  }

  enqueue(send: Insert["send"], restore: Insert["restore"]): Promise<void> {
    if (this.closed || this.stopped || this.unknown || this.stopController) {
      restore();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.restoreWaiting(), PROMPT_TIMEOUT_MS);
      this.waiting.push({ send, restore, finish: () => { clearTimeout(timer); resolve(); } });
      void this.drain();
    });
  }

  restoreWaiting() {
    // restoreSubmission prepends to newer text, including a newer draft.
    for (const item of this.waiting.splice(0).reverse()) {
      item.restore();
      item.finish();
    }
  }

  private async drain() {
    if (!this.accepted || this.inserting) return;
    while (this.waiting.length && this.attempt !== "ended") {
      const item = this.waiting.shift()!;
      const controller = new AbortController();
      this.inserting = controller;
      const timer = setTimeout(() => controller.abort(), PROMPT_TIMEOUT_MS);
      try {
        const result = await item.send(controller.signal);
        if (result !== "accepted") {
          if (result === "unknown") this.unknown = true;
          this.restoreWaiting();
          item.restore();
        }
      } finally {
        clearTimeout(timer);
        this.inserting = undefined;
        this.wakeStop?.();
        item.finish();
      }
    }
  }

  async stop<T>(statusUrl: string, abort: (signal: AbortSignal, mcpWaitId?: string) => Promise<T>): Promise<T | undefined> {
    if (this.closed || this.stopped || this.stopController) return;
    this.restoreWaiting();
    const controller = new AbortController();
    this.stopController = controller;
    const { signal } = controller;
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const timer = setTimeout(() => {
      controller.abort(new Error(STOP_UNCONFIRMED));
      this.inserting?.abort();
    }, STOP_TIMEOUT_MS);
    try {
      // Recheck after waking: agent_end can arrive before the ACK's waiter
      // runs. Neither an ACK nor a status probe identifies the next attempt.
      let mcpWaitId: string | undefined;
      if (!this.accepted && !this.observed && this.attempt !== "ended") {
        void this.probe(statusUrl, signal, id => { mcpWaitId = id; this.wakeStop?.(); });
      }
      while (!this.closed && !mcpWaitId && (this.attempt === "ended" || this.inserting || (!this.accepted && !this.observed))) {
        const ready = new Promise<void>((resolve) => { this.wakeStop = resolve; });
        await Promise.race([ready, cancelled]);
        signal.throwIfAborted();
      }
      // A late admission/probe must not issue an abort after the deadline.
      signal.throwIfAborted();
      this.wakeStop = undefined;
      if (!this.closed) return await Promise.race([abort(signal, mcpWaitId), cancelled]);
    } finally {
      clearTimeout(timer);
      this.stopController = undefined;
      this.wakeStop = undefined;
      controller.abort();
    }
  }

  private async probe(url: string, signal: AbortSignal, cancelWait: (id: string) => void) {
    while (!signal.aborted && !this.closed && !this.accepted && !this.observed) {
      await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
      if (signal.aborted || this.closed || this.accepted || this.observed) return;
      try {
        const res = await fetch(url, { signal, cache: "no-store" });
        if (!res.ok) continue;
        const data = await res.json();
        // isPromptRunning alone includes preflight, before an abort can work.
        if (signal.aborted || this.closed || this.accepted || this.observed) return;
        if (data?.running !== true) continue;
        if (this.requestId && data.state?.mcpWaitId === this.requestId) return cancelWait(this.requestId);
        if (data.state?.isStreaming === true) this.observeStart();
      } catch {
        // HTTP admission or an agent_start can still wake Stop.
      }
    }
  }
}
