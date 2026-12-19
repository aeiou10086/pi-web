"use client";

import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { terminalFontSize, useChatAppearance } from "@/hooks/useChatAppearance";
import { useI18n } from "@/hooks/useI18n";
import { setTerminalTheme, useTerminalTheme } from "@/hooks/useTerminalTheme";
import { subscribeFontPreferences } from "@/hooks/useFontPreferences";
import { readFontWeight } from "@/lib/font-preferences";
import { createTerminalWriter, requestTerminalAttachment, terminalRequest } from "@/lib/terminal-client";
import { attachTerminalInput, fitTerminal } from "@/lib/terminal-xterm";
import { isRemoteIoPath } from "@/lib/remote-io-path";
import { reserveStream } from "@/lib/stream-budget";
import { pageId, trackEventSource } from "@/lib/page-debug";
import { applyTerminalModifiers, terminalExtraKeySequence, type TerminalExtraKey } from "@/lib/terminal-extra-keys";
import type { TerminalEvent } from "@/lib/terminal-manager";
import { TERMINAL_XTERM_THEMES } from "@/lib/terminal-theme";
import { attachTouchPaste, canReadClipboard, keepPasteOutOfTextarea, TOUCH_PASTE_HELD_CLASS } from "@/lib/terminal-touch-paste";
import { TerminalExtraKeys, useTerminalExtraKeysVisible, useTerminalModifiers } from "./TerminalExtraKeys";
import type { TerminalTab } from "./terminal-tab-state";

interface Props {
  tab: TerminalTab;
  active: boolean;
  onNew: () => void;
  onRestart: () => void;
  onClosed: () => void;
  onCloseError: () => void;
}

function shouldAutofocusTerminal() {
  // On touch devices, let a real tap focus xterm and open the software keyboard.
  // Programmatic focus can leave iOS focused without showing its keyboard.
  return window.matchMedia("(pointer: fine)").matches;
}

export function TerminalPanel({ tab, active, onNew, onRestart, onClosed, onCloseError }: Props) {
  const { t } = useI18n();
  const { id, cwd, restored, sessionId } = tab;
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const startRef = useRef<Promise<void>>(Promise.resolve());
  const writerRef = useRef<ReturnType<typeof createTerminalWriter> | null>(null);
  const activateRef = useRef<(() => () => void) | null>(null);
  const callbacksRef = useRef({ onClosed, onCloseError, t });
  callbacksRef.current = { onClosed, onCloseError, t };
  const [status, setStatus] = useState<"connecting" | "ready" | "exited" | "error">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [reconnectKey, setReconnectKey] = useState(0);
  const { modifiers, consumeModifiers, toggleModifier } = useTerminalModifiers();
  const showExtraKeys = useTerminalExtraKeysVisible();
  const theme = useTerminalTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const fontSize = terminalFontSize(useChatAppearance().fontSize);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const refitRef = useRef<() => void>(() => {});

  const sendExtraKey = (key: TerminalExtraKey) => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    const sequence = terminalExtraKeySequence(key, consumeModifiers(), terminal.modes.applicationCursorKeysMode);
    terminal.input(sequence, true);
  };

  const pasteRef = useRef<(() => void) | null>(null);
  const pasteFromClipboard = () => pasteRef.current?.();

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let started = false;
    let activePanel = false;
    let suspended = false;
    let releaseSlot: (() => void) | undefined;
    let events: EventSource | null = null;
    let offset: number | undefined;
    let connected = false;
    let parked = false;
    let exited = false;
    let inputFailed = false;
    // Each connection's first output is history: what the shell printed before this page
    // connected. xterm answers the questions in it again (cursor position, colours, device
    // attributes) and the programs that asked have gone, so the shell would take the answers
    // as typing. Only user input passes while history is being drawn. A shell this panel
    // just started has had no page yet: it may still be waiting for the answer (fish 4.1+ asks
    // for the device attributes at startup), so its first output is answered.
    let awaitingHistory = false;
    setStatus("connecting");
    setError(null);
    setExitCode(null);

    const readTerminalFont = () => {
      const style = getComputedStyle(container);
      return {
        fontFamily: style.getPropertyValue("--font-mono").trim() || "monospace",
        // Base weights stop at 600, so xterm's default bold (700) stays heavier.
        fontWeight: readFontWeight(style.getPropertyValue("--font-mono-weight")),
      };
    };
    const terminal = new Terminal({
      cursorBlink: true,
      ...readTerminalFont(),
      fontSize: fontSizeRef.current,
      lineHeight: 1.25,
      scrollback: 8000,
      screenReaderMode: true,
      disableStdin: true,
      theme: TERMINAL_XTERM_THEMES[themeRef.current],
    });
    terminalRef.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
    const detachTouchPaste = terminal.element && screen && terminal.textarea && window.matchMedia("(any-pointer: coarse)").matches
      ? attachTouchPaste(terminal.element, screen, terminal.textarea)
      : () => {};
    const detachPasteGuard = terminal.textarea ? keepPasteOutOfTextarea(terminal.textarea) : () => {};
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === "v") return false;
      if ((event.ctrlKey || event.metaKey) && key === "c" && terminal.hasSelection()) return false;
      return true;
    });

    const failInput = (reason: Error) => {
      if (disposed || exited) return;
      inputFailed = true;
      input.cancel();
      terminal.options.disableStdin = true;
      setError(reason.message);
      setStatus("error");
    };
    const writer = createTerminalWriter(id, failInput);
    writerRef.current = writer;
    // A parked tab already verified this PTY. Its first key need not wait
    // for the output socket, but a paste must wait for xterm's current modes.
    const canSend = () => activePanel && (connected || parked) && !exited && !inputFailed
      && !terminal.options.disableStdin && !!container.offsetWidth && !!container.offsetHeight;
    const input = attachTerminalInput(terminal, canSend, writer.write,
      data => applyTerminalModifiers(data, consumeModifiers()),
      () => window.confirm(callbacksRef.current.t("terminal.confirmMultilinePaste")),
    );
    pasteRef.current = () => {
      if (canSend()) input.paste(navigator.clipboard.readText());
    };
    const interceptPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData && input.capturePaste(event.clipboardData);
      if (text == null) return;
      // Capture before xterm normalizes newlines and applies the old mode.
      event.preventDefault();
      event.stopPropagation();
      terminal.element?.classList.remove(TOUCH_PASTE_HELD_CLASS);
      if (canSend()) input.paste(text);
    };
    container.addEventListener("paste", interceptPaste, true);
    let fitOnRender = false;
    let needsInitialResize = false;
    const resizePty = () => {
      if (disposed || !connected || exited || inputFailed || fitOnRender) return;
      writer.resize(Math.max(2, terminal.cols), Math.max(2, terminal.rows));
      // A newly visible panel may still be using its pre-hide dimensions.
      // Commands sent at ready must follow the resize in the same PTY queue.
      if (needsInitialResize) {
        needsInitialResize = false;
        setStatus("ready");
      }
    };
    const onResize = terminal.onResize(resizePty);
    // The closed desktop panel clips a full-width host. xterm pauses rendering
    // there, so fitting against its old canvas height can turn reflow into a
    // scroll up. Wait for its first visible render, not merely a nonzero width.
    const fitAndResize = () => {
      if (!activePanel || !container.offsetWidth || !container.offsetHeight) {
        fitOnRender = true;
        return;
      }
      if (fitOnRender) {
        terminal.refresh(0, terminal.rows - 1);
        return;
      }
      fitTerminal(terminal, () => fit.fit());
      if (needsInitialResize) resizePty();
    };
    const onRender = terminal.onRender(() => {
      if (!fitOnRender || !activePanel) return;
      fitOnRender = false;
      fitAndResize();
    });
    refitRef.current = fitAndResize;
    const resizeObserver = new ResizeObserver(fitAndResize);
    resizeObserver.observe(container);
    const updateFont = () => {
      if (disposed) return;
      const font = readTerminalFont();
      terminal.options.fontFamily = font.fontFamily;
      terminal.options.fontWeight = font.fontWeight;
      fitAndResize();
    };
    const unsubscribeFonts = subscribeFontPreferences(updateFont);

    const disconnect = () => {
      input.cancel();
      parked = connected = false;
      terminal.options.disableStdin = true;
      releaseSlot?.();
      releaseSlot = undefined;
    };
    const attach = () => {
      // `holder`: the page, for the Debug panel's connected pages.
      const query = new URLSearchParams({ holder: pageId() });
      if (offset !== undefined) query.set("after", String(offset));
      events = trackEventSource("terminal", new EventSource(`/api/terminal/${encodeURIComponent(id)}/events?${query}`), cwd);
      const receive = (event: TerminalEvent) => {
        if (event.type === "output") {
          const history = awaitingHistory || (!!event.reset && offset !== undefined);
          awaitingHistory = false;
          if (event.reset) input.reset(event.offset > event.data.length);
          else if (offset !== undefined && event.offset <= offset) return input.output("", history);
          input.output(event.data, history);
          offset = event.offset;
        } else {
          // The initial resize can race a retained exit snapshot in either order.
          exited = true;
          void writer.stop();
          disconnect();
          setError(null);
          setExitCode(event.type === "exit" ? event.exitCode : null);
          setStatus("exited");
        }
      };
      events.onmessage = (message) => {
        try { receive(JSON.parse(message.data) as TerminalEvent); }
        catch (error) {
          // A failed snapshot leaves the terminal's paste mode unknown.
          failInput(error instanceof Error ? error : new Error(String(error)));
          void writer.stop();
          disconnect();
        }
      };
      events.onopen = () => {
        // Also runs when the browser reconnects the stream by itself.
        if (connected) input.cancel();
        awaitingHistory = restored || reconnectKey > 0 || offset !== undefined;
        parked = false;
        connected = true;
        if (inputFailed) return;
        terminal.options.disableStdin = false;
        needsInitialResize = true;
        fitAndResize();
        if (shouldAutofocusTerminal() && container.offsetWidth && container.offsetHeight) terminal.focus();
      };
      events.onerror = () => {
        if (disposed || exited) return;
        input.cancel();
        parked = connected = false;
        terminal.options.disableStdin = true;
        if (events?.readyState === EventSource.CLOSED) {
          disconnect();
          setStatus("error");
        } else if (!inputFailed) setStatus("connecting");
      };
      return () => {
        // Parking is not a network failure. A second park before onopen
        // must preserve input eligibility, too.
        input.cancel();
        parked = (connected || parked) && !exited && !inputFailed;
        connected = false;
        if (events) {
          events.onopen = events.onmessage = events.onerror = null;
          events.close();
          events = null;
        }
        if (parked && !disposed) setStatus("connecting");
      };
    };
    const connect = () => {
      if (releaseSlot || !activePanel || !started || suspended || disposed || exited || !navigator.onLine) return;
      releaseSlot = reserveStream("panel", attach);
    };
    activateRef.current = () => {
      activePanel = true;
      if (fitOnRender) fitAndResize();
      connect();
      return () => {
        activePanel = false;
        input.cancel();
        fitOnRender = true;
        releaseSlot?.();
        releaseSlot = undefined;
      };
    };

    // Keep only the record (including bounded output after exit) while a
    // mounted tab is detached. This never creates a shell or resends input.
    let renewing = false;
    const renew = async () => {
      if (renewing || disposed || !started || connected || suspended || exited || !navigator.onLine) return;
      renewing = true;
      try {
        await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "keep_alive" }),
        });
      } catch { /* a reconnect reports a missing terminal */ }
      finally { renewing = false; }
    };
    const heartbeat = setInterval(() => void renew(), 30_000);

    startRef.current = (async () => {
      // Size an empty terminal for creation before the activation effect runs.
      if (container.offsetWidth && container.offsetHeight) fit.fit();
      // Restoration is a lookup only. Verify the PTY before even an online
      // event can attach this tab to a previous (possibly local) shell.
      const restoring = restored || reconnectKey > 0;
      await requestTerminalAttachment({ id, cwd, sessionId }, terminal.cols, terminal.rows, isRemoteIoPath(cwd), restoring);
      if (disposed) return;
      started = true;
      // A restored, initially inactive tab has verified the existing PTY
      // but has never held a socket on this page. Its first key is valid.
      if (restoring && !suspended && navigator.onLine && !inputFailed) {
        parked = true;
        terminal.options.disableStdin = false;
      }
      connect();
      if (restored || reconnectKey > 0) void renew();
    })().catch((reason: Error) => {
      if (disposed) return;
      setError(reason.message);
      setStatus("error");
    });

    const pageHide = () => {
      suspended = true;
      disconnect();
      if (!exited && !inputFailed) setStatus("connecting");
    };
    const resume = () => { suspended = false; connect(); void renew(); };
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    window.addEventListener("offline", pageHide);
    window.addEventListener("online", resume);
    return () => {
      disposed = true;
      activateRef.current = null;
      clearInterval(heartbeat);
      disconnect();
      void writer.stop();
      resizeObserver.disconnect();
      unsubscribeFonts();
      pasteRef.current = null;
      container.removeEventListener("paste", interceptPaste, true);
      input.dispose();
      onRender.dispose();
      onResize.dispose();
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      window.removeEventListener("offline", pageHide);
      window.removeEventListener("online", resume);
      detachTouchPaste();
      detachPasteGuard();
      terminal.dispose();
      terminalRef.current = null;
      refitRef.current = () => {};
    };
  }, [id, cwd, restored, sessionId, reconnectKey, consumeModifiers]);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = TERMINAL_XTERM_THEMES[theme];
  }, [theme]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || terminal.options.fontSize === fontSize) return;
    // A refit sends the new cols/rows to the shell through onResize, as a font change does.
    terminal.options.fontSize = fontSize;
    refitRef.current();
  }, [fontSize]);

  useEffect(() => {
    if (!active || tab.closing) return;
    if (shouldAutofocusTerminal()) terminalRef.current?.focus();
    return activateRef.current?.();
  }, [active, tab.closing, id, cwd, restored, sessionId, reconnectKey, consumeModifiers]);

  useEffect(() => {
    if (!tab.closing) return;
    let cancelled = false;
    if (terminalRef.current) terminalRef.current.options.disableStdin = true;
    void (async () => {
      await startRef.current;
      await writerRef.current?.stop();
      await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true });
      if (!cancelled) callbacksRef.current.onClosed();
    })().catch((reason: Error) => {
      if (cancelled) return;
      setError(reason.message);
      setStatus("error");
      callbacksRef.current.onCloseError();
    });
    return () => { cancelled = true; };
  }, [id, tab.closing]);

  const nextTheme = theme === "dark" ? "light" : "dark";
  const themeLabel = nextTheme === "light" ? "terminal.lightTheme" : "terminal.darkTheme";

  return (
    <section className="terminal-panel" data-terminal-theme={theme} aria-label={t("terminal.title")}>
      <header className="terminal-panel-header">
        <div className="terminal-panel-path">
          <span className={`terminal-status-dot is-${status}`} title={t(`terminal.${status}`)} />
          <span title={cwd}>{isRemoteIoPath(cwd) ? `SSH · ${cwd}` : cwd}</span>
        </div>
        <div className="terminal-panel-actions">
          {status === "error" && (
            <button type="button" onClick={() => setReconnectKey((key) => key + 1)} disabled={Boolean(tab.closing)} title={t("terminal.reconnect")} aria-label={t("terminal.reconnect")}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2" />
              </svg>
            </button>
          )}
          <button type="button" onClick={() => setTerminalTheme(nextTheme)} title={t(themeLabel)} aria-label={t(themeLabel)}>
            {nextTheme === "light" ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            )}
          </button>
          <button type="button" onClick={onNew} title={t("terminal.new")} aria-label={t("terminal.new")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <button type="button" onClick={onRestart} disabled={Boolean(tab.closing)} title={t("terminal.restart")} aria-label={t("terminal.restart")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 11a8 8 0 1 0-2.34 5.66" /><polyline points="20 4 20 11 13 11" />
            </svg>
          </button>
        </div>
      </header>
      <div>
        {error && <div className="terminal-panel-error" role="alert">{error}</div>}
        {status === "exited" && <div className="terminal-panel-exit" role="status">{exitCode === null ? t("terminal.exited") : t("terminal.exitCode", { code: exitCode })}</div>}
      </div>
      <div className="terminal-xterm"><div ref={containerRef} className="terminal-xterm-host" /></div>
      {showExtraKeys && <TerminalExtraKeys modifiers={modifiers} onKey={sendExtraKey} onToggleModifier={toggleModifier} onPaste={canReadClipboard() ? pasteFromClipboard : undefined} />}
    </section>
  );
}
