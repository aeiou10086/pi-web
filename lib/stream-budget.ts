import type { AgentEventSourceLike } from "./agent-event-connection";

// On HTTP/1.1 the browser can indefinitely queue *all* commands behind six
// EventSources. Coordinate across tabs before creating any persistent request.
// Two shared slots, plus one each for the foreground chat and side panel.
// Never send session IDs, paths, or event contents between windows.
type Kind = "agent" | "panel";
const prefix = "pi-web:sse:v1:";
const local = new Set<string>();

async function trySlot(name: string, occupy: () => Promise<void>): Promise<boolean> {
  if (navigator.locks) {
    return navigator.locks.request(prefix + name, { ifAvailable: true }, async lock => {
      if (!lock) return false;
      await occupy();
      return true;
    });
  }
  // Without Web Locks only the focused document may acquire slots.
  if (local.has(name)) return false;
  local.add(name);
  try { await occupy(); } finally { local.delete(name); }
  return true;
}

export function reserveStream(kind: Kind, start: () => () => void): () => void {
  const protocol = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.nextHopProtocol;
  if (protocol === "h2" || protocol === "h3") return start();

  let disposed = false;
  let release: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;
  let foregroundSlot = false;
  const localOnly = !navigator.locks;
  const focus = () => document.visibilityState === "visible" && document.hasFocus();
  // A focused window may request the overflow slot back. Do not interrupt a
  // background stream just because the user briefly switched to another app.
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(prefix + kind);
  const hold = (priority: boolean) => new Promise<void>(resolve => {
    if (disposed) return resolve();
    foregroundSlot = priority;
    const stop = start();
    release = () => {
      release = undefined;
      if (channel) channel.onmessage = null;
      try { stop(); } finally { resolve(); }
    };
    if (priority && channel) channel.onmessage = () => { if (!focus()) release?.(); };
  });
  const check = async () => {
    if (disposed || checking) return;
    checking = true;
    clearTimeout(timer);
    try {
      if (localOnly && !focus()) return;
      for (const slot of ["0", "1"]) {
        if (disposed || await trySlot(slot, () => hold(false))) return;
      }
      if (disposed || !focus()) return;
      if (await trySlot(kind, () => hold(true))) return;
      if (!disposed && focus()) channel?.postMessage("yield");
    } catch (error) {
      console.warn("Unable to acquire Pi Web event stream slot", error);
    } finally {
      checking = false;
      if (!disposed) timer = setTimeout(check, focus() ? 250 : 2_000);
    }
  };
  const wake = () => { void check(); };
  const onVisibility = () => {
    if ((localOnly && !focus()) || (foregroundSlot && document.visibilityState === "hidden")) release?.();
    else wake();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", wake);
  if (localOnly) window.addEventListener("blur", onVisibility);
  wake();
  return () => {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", wake);
    window.removeEventListener("blur", onVisibility);
    release?.();
    channel?.close();
  };
}

// Preserve the existing connected/timeout/retry handshake. A yielded stream
// must notify the owner rather than leaving an already-ready attempt behind.
export function agentEventSource(url: string): AgentEventSourceLike {
  let current: EventSource | undefined;
  let closed = false;
  const proxy: AgentEventSourceLike = {
    get readyState() { return closed ? EventSource.CLOSED : current?.readyState ?? EventSource.CONNECTING; },
    onmessage: null,
    onerror: null,
    close() { closed = true; cancel(); },
  };
  const cancel = reserveStream("agent", () => {
    const source = new EventSource(url);
    current = source;
    source.onmessage = event => proxy.onmessage?.(event);
    source.onerror = event => proxy.onerror?.(event);
    return () => {
      current = undefined;
      source.onmessage = source.onerror = null;
      source.close();
      if (!closed) proxy.onerror?.(new Event("error"));
    };
  });
  return proxy;
}
