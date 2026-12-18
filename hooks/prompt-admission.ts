// The server serializes admission in *arrival* order. Even fetches started in
// the same task can arrive in the opposite order. Keep one gate per turn.
export const PROMPT_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;
const PROBE_INTERVAL_MS = 250;

type Insert = {
  send: (signal: AbortSignal) => Promise<"accepted" | "rejected" | "unknown">;
  restore: () => void;
  finish: () => void;
};

export class PromptAdmission {
  private cancelOriginal?: () => void;
  private accepted: boolean;
  private observed = false;
  private unknown = false;
  private closed = false;
  private stopped = false;
  private waiting: Insert[] = [];
  private inserting?: AbortController;
  private stopController?: AbortController;
  private wakeStop?: () => void;

  // A resumed turn has no local original to wait for.
  constructor(cancelOriginal?: () => void) {
    this.cancelOriginal = cancelOriginal;
    this.accepted = !cancelOriginal;
  }

  get preparing() { return !!this.cancelOriginal; }
  get awaitingAdmission() { return !this.closed && !this.accepted && !this.observed && !this.unknown; }
  get ended() { return this.closed; }
  get stopConfirmed() { return this.stopped; }

  confirmStop() {
    this.stopped = true;
    this.close();
  }

  dispatch() {
    this.cancelOriginal = undefined;
  }

  // A live turn is enough to target Stop, never to release inserts.
  observeStart() {
    if (this.closed || this.preparing) return;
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
    if (this.closed || this.unknown || this.stopController) {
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
    while (this.waiting.length) {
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

  async stop<T>(statusUrl: string, abort: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (this.closed || this.stopController) return;
    this.restoreWaiting();
    const controller = new AbortController();
    this.stopController = controller;
    const { signal } = controller;
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const timer = setTimeout(() => {
      controller.abort(new Error("Stop not confirmed. Check the current turn before trying again."));
      this.inserting?.abort();
    }, STOP_TIMEOUT_MS);
    try {
      if (this.inserting || (!this.accepted && !this.observed)) {
        const ready = new Promise<void>((resolve) => { this.wakeStop = resolve; });
        if (!this.accepted && !this.observed) void this.probe(statusUrl, signal);
        await Promise.race([ready, cancelled]);
      }
      // A late admission/probe must not issue an abort after the deadline.
      signal.throwIfAborted();
      if (!this.closed) return await Promise.race([abort(signal), cancelled]);
    } finally {
      clearTimeout(timer);
      this.stopController = undefined;
      this.wakeStop = undefined;
      controller.abort();
    }
  }

  private async probe(url: string, signal: AbortSignal) {
    while (!signal.aborted && !this.closed && !this.accepted && !this.observed) {
      await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
      if (signal.aborted || this.closed || this.accepted || this.observed) return;
      try {
        const res = await fetch(url, { signal, cache: "no-store" });
        if (!res.ok) continue;
        const data = await res.json();
        // isPromptRunning alone includes preflight, before an abort can work.
        if (!signal.aborted && data?.running === true && data.state?.isStreaming === true) this.observeStart();
      } catch {
        // HTTP admission or an agent_start can still wake Stop.
      }
    }
  }
}
