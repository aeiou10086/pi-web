import type { IEvent, Terminal } from "@xterm/xterm";

// These two details of the pinned xterm 6 implementation have no public
// equivalent. Keep fallbacks for upgrades and test against the real parser.
type Xterm = Terminal & { _core?: {
  coreService?: { onUserInput?: IEvent<void> };
  _bufferService?: { scrollLines(delta: number): void };
} };

type Pending = { paste: string | undefined } | { data: string };

/** Keep raw pastes ahead of subsequent input until the snapshot has restored
 * bracketed-paste mode. Nothing already handed to the writer is stored here. */
export function attachTerminalInput(
  terminal: Xterm,
  enabled: () => boolean,
  write: (data: string) => void,
  modify: (data: string) => string,
  confirmMultilinePaste: () => boolean,
) {
  let awaitingSnapshot = true;
  // A bounded reset can omit DECSET 2004. An incremental suffix cannot
  // tell us whether that happened, so retain the flag across reconnects.
  let truncated = false;
  const needsConfirmation = (text: string) => truncated && !terminal.modes.bracketedPasteMode && /[\r\n]/.test(text);
  let parsing = 0;
  let replaying = 0;
  let pasting = false;
  const pending: Pending[] = [];
  const cancel = () => {
    awaitingSnapshot = true;
    pending.length = 0;
  };
  const flush = () => {
    if (!pending.length || awaitingSnapshot || parsing) return;
    if (!enabled()) return cancel();
    while (pending.length) {
      const item = pending[0];
      if ("paste" in item) {
        if (item.paste === undefined) return;
        if (needsConfirmation(item.paste)) {
          const accepted = confirmMultilinePaste();
          if (pending[0] !== item) return; // detached while confirming
          if (!accepted || !enabled()) {
            pending.length = 0; // never send an Enter queued behind a rejected paste
            return;
          }
        }
      }
      pending.shift();
      if ("data" in item) write(item.data);
      else if (item.paste) {
        // paste() synchronously emits onData. Don't put it behind later keys.
        pasting = true;
        try { terminal.paste(item.paste); }
        finally { pasting = false; }
      }
    }
  };

  // CoreService fires onUserInput immediately before exactly one onData for
  // keys, IME commits, paste and input(..., true), never for parser replies.
  let userInput = false;
  const input = terminal._core?.coreService?.onUserInput?.(() => { userInput = true; }) ?? terminal.onKey(() => {
    userInput = true;
    queueMicrotask(() => { userInput = false; });
  });
  const data = terminal.onData((text) => {
    const fromUser = userInput;
    userInput = false;
    if (!enabled()) return;
    if (pasting) return write(text);
    if (!fromUser) {
      // A new shell can be waiting for a startup reply. It must not wait
      // behind a paste permission prompt; history replies never go out.
      if (!replaying) write(text);
      return;
    }
    const value = modify(text);
    if (pending.length) pending.push({ data: value });
    else write(value); // in particular, a verified, parked tab's first key
  });

  return {
    reset(historyTruncated: boolean) {
      truncated = historyTruncated;
      terminal.reset();
    },
    capturePaste(clipboard: DataTransfer) {
      const defer = awaitingSnapshot || parsing > 0 || pending.length > 0;
      if (!defer && !truncated) return;
      const text = clipboard.getData("text/plain");
      if (defer || needsConfirmation(text)) return text;
    },
    paste(text: string | Promise<string>) {
      const item = { paste: typeof text === "string" ? text : undefined };
      pending.push(item);
      if (typeof text === "string") flush();
      else {
        // Reserve the button's position at click time, not when iOS grants
        // clipboard access. A cancelled read cannot rejoin a newer queue.
        const finish = (value: string) => {
          item.paste = value;
          if (pending[0] === item) flush();
        };
        void text.then(finish, () => finish(""));
      }
    },
    output(text: string, history: boolean) {
      const snapshot = awaitingSnapshot || history;
      awaitingSnapshot = false;
      if (!text) return flush(); // an up-to-date reconnect has an empty suffix
      if (!snapshot) return terminal.write(text);
      parsing++;
      if (history) replaying++;
      terminal.write(text, () => {
        if (history) replaying--;
        parsing--;
        flush();
      });
    },
    cancel,
    dispose() { cancel(); input.dispose(); data.dispose(); },
  };
}

/** Reflow can both insert wrapped rows and pull rows into scrollback. Track
 * the logical line, not its old row number or distance from the bottom. */
export function fitTerminal(terminal: Xterm, fit: () => void) {
  const buffer = terminal.buffer.active;
  if (buffer.type !== "normal") return fit();
  const top = buffer.viewportY;
  if (top === buffer.baseY) {
    fit();
    if (buffer.viewportY < buffer.baseY) terminal.scrollToBottom();
    return;
  }
  let start = top;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  const column = (top - start) * terminal.cols;
  const marker = terminal.registerMarker(start - buffer.baseY - buffer.cursorY);
  try {
    fit();
    if (!marker || marker.isDisposed) return;
    let line = marker.line;
    const target = line + Math.floor(column / terminal.cols);
    while (line < target && buffer.getLine(line + 1)?.isWrapped) line++;
    line = Math.min(line, buffer.baseY);
    if (line === buffer.viewportY) return;
    // The browser's scrollToLine is relative to the *old pixel position*
    // until the next frame. Scroll the buffer in rows and let xterm sync its
    // viewport now, without a delayed callback overriding a new user scroll.
    const service = terminal._core?._bufferService;
    if (service?.scrollLines) {
      service.scrollLines(line - buffer.viewportY);
      terminal.refresh(0, terminal.rows - 1);
    } else terminal.scrollToLine(line);
  } finally {
    marker?.dispose();
  }
}
