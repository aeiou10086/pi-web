// One browser prompt, not one session. POST dispatch is not admission: HTTP
// requests can overtake one another before the server's admission lock.
const STOP_TIMEOUT_MS = 5_000;
const PROBE_INTERVAL_MS = 250;
const INSERT_TIMEOUT_MS = 60_000;

type Insert = {
  send: (sid: string) => Promise<boolean>;
  restore: () => void;
  finish: () => void;
};

export class PromptAdmission {
  private cancelOriginal?: () => void;
  private sid?: string;
  private accepted = false;
  private observed = false;
  private unknown = false;
  private closed = false;
  private inserting = false;
  private inserts: Insert[] = [];
  private wakeStop?: () => void;
  private stopController?: AbortController;

  constructor(cancelOriginal: () => void) {
    this.cancelOriginal = cancelOriginal;
  }

  get preparing() { return !!this.cancelOriginal; }
  get awaitingAdmission() { return !this.closed && !this.accepted && !this.observed && !this.unknown; }

  dispatch(sid: string) {
    this.sid = sid;
    this.cancelOriginal = undefined;
  }

  // A start event also wakes Stop when the HTTP response is stuck. Only
  // successful admission releases inserts; never replay an ambiguous POST.
  observeStart() {
    if (!this.sid || this.closed) return;
    this.observed = true;
    this.wakeStop?.();
  }

  accept() {
    if (this.closed) return;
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
    this.stopController?.abort();
    this.wakeStop?.();
    this.restoreWaiting();
    const cancel = this.cancelOriginal;
    this.cancelOriginal = undefined;
    cancel?.();
  }

  enqueue(send: Insert["send"], restore: Insert["restore"]): Promise<void> {
    if (this.closed || this.unknown) {
      restore();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.restoreWaiting(), INSERT_TIMEOUT_MS);
      this.inserts.push({ send, restore, finish: () => { clearTimeout(timer); resolve(); } });
      void this.drain();
    });
  }

  private restoreWaiting() {
    // restoreSubmission prepends to any newer draft.
    for (const item of this.inserts.splice(0).reverse()) {
      item.restore();
      item.finish();
    }
  }

  private async drain() {
    if (!this.accepted || !this.sid || this.inserting) return;
    this.inserting = true;
    try {
      while (this.inserts.length) {
        const item = this.inserts.shift()!;
        try {
          if (!await item.send(this.sid)) this.restoreWaiting();
        } finally {
          item.finish();
        }
      }
    } finally {
      this.inserting = false;
    }
  }

  // An idle sample before admission proves nothing. Race positive evidence
  // against acknowledgement, teardown and a deadline (including a hung GET).
  async stop(sid: string, abort: (signal: AbortSignal) => Promise<void>) {
    if (this.closed || this.sid !== sid || this.stopController) return;
    this.restoreWaiting();
    const controller = new AbortController();
    this.stopController = controller;
    const { signal } = controller;
    const ready = new Promise<void>((resolve) => { this.wakeStop = resolve; });
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Stop not confirmed. Check the current turn before trying again.")), STOP_TIMEOUT_MS);
    });
    try {
      if (!this.accepted && !this.observed) {
        await Promise.race([ready, this.probe(sid, signal), deadline]);
      }
      // The signal reaches fetch itself: a timed-out POST must not sit in
      // the browser's connection queue and abort a later turn.
      if (!this.closed) await Promise.race([abort(signal), deadline]);
    } catch (error) {
      if (!this.closed) throw error;
    } finally {
      clearTimeout(timer!);
      this.stopController = undefined;
      this.wakeStop = undefined;
      controller.abort();
    }
  }

  private async probe(sid: string, signal: AbortSignal) {
    while (!signal.aborted && !this.closed && !this.accepted && !this.observed) {
      await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
      if (signal.aborted || this.closed || this.accepted || this.observed) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`, { signal, cache: "no-store" });
        if (!res.ok) continue;
        const { running, state } = await res.json();
        // isPromptRunning also covers SDK preflight before a run exists;
        // aborting at that point can succeed without stopping the prompt.
        if (!signal.aborted && running && state?.isStreaming) {
          this.observed = true;
          return;
        }
      } catch {
        // The POST or SSE can still acknowledge this prompt.
      }
    }
  }
}
