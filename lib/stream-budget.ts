import type { AgentEventSourceLike } from "./agent-event-connection";
import { readHttpProtocol } from "./page-debug";

// HTTP/1.1 gives all tabs six sockets together. Leave two for short requests:
// two shared streams, plus a foreground chat and panel. The only cross-page
// message asks the previous foreground page to yield; no ids, URLs or data.
type Kind = "agent" | "panel";
type Slot = Kind | "0" | "1";
type Holder = { kind: Kind; permit: { slot: Slot; unlock: () => void } };
const prefix = "pi-web:sse:v1:";
const heldHere = new Map<Slot, Holder>();

// A lock can outlive the subscription that acquired it. Resolve on grant, but
// keep the Web Locks callback pending until the last holder returns the slot.
function tryWebLock(locks: LockManager, slot: Slot): Promise<(() => void) | undefined> {
  return new Promise((resolve, reject) => {
    locks.request(prefix + slot, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(undefined);
      return new Promise<void>((unlock) => resolve(unlock));
    }).catch(reject);
  });
}

function returnSlot(holder: Holder) {
  let permit = holder.permit;
  const panel = heldHere.get("panel");
  if (permit.slot === "agent" && panel?.kind === "agent") {
    // Whichever chat closes first, keep the survivor's socket (and handshake)
    // intact. Pass it the agent lock and return the borrowed panel lock instead.
    heldHere.set("agent", panel);
    permit = panel.permit;
    panel.permit = holder.permit;
  }
  heldHere.delete(permit.slot);
  permit.unlock();
}

function lockManager(): LockManager | undefined {
  try { return navigator.locks; } catch { return undefined; }
}

export function reserveStream(kind: Kind, start: () => () => void): () => void {
  const protocol = readHttpProtocol();
  if (protocol === "h2" || protocol === "h3" || typeof document === "undefined" || typeof document.hasFocus !== "function") {
    return start();
  }

  let locks = lockManager();
  let channel: BroadcastChannel | undefined;
  if (locks && typeof BroadcastChannel !== "undefined") {
    try { channel = new BroadcastChannel(prefix + "foreground"); } catch { /* yield on blur instead */ }
  }
  let disposed = false;
  let suspended = false;
  let checking = false;
  let foreground = false;
  let release: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const focused = () => document.visibilityState === "visible" && document.hasFocus();
  const eligible = (priority: boolean) => !disposed && !suspended && ((!priority && locks) || focused());

  const trySlot = async (slot: Slot, priority: boolean) => {
    if (heldHere.has(slot) || !eligible(priority)) return false;
    const unlock = locks ? await tryWebLock(locks, slot) : () => {};
    if (!unlock) return false;
    // Focus, selection, or the other chat may have changed during the request.
    // Never begin a loan after the agent slot has already been returned.
    if (!eligible(priority) || heldHere.has(slot) ||
        (kind === "agent" && slot === "panel" && !heldHere.has("agent"))) {
      unlock();
      return false;
    }
    foreground = priority;
    const holder = { kind, permit: { slot, unlock } };
    heldHere.set(slot, holder);
    let stop: () => void;
    try { stop = start(); } catch (error) {
      returnSlot(holder);
      throw error;
    }
    await new Promise<void>((resolve) => {
      release = () => {
        release = undefined;
        try { stop(); } finally { returnSlot(holder); resolve(); }
      };
      if (!eligible(priority)) release();
    });
    return true;
  };

  const check = async () => {
    if (disposed || suspended || checking) return;
    checking = true;
    clearTimeout(timer);
    try {
      if (locks && (await trySlot("0", false) || await trySlot("1", false))) return;
      if (!eligible(true)) return;
      // A side chat is also an AgentEventConnection, in place of the panel.
      const slot = kind === "agent" && heldHere.has("agent") ? "panel" : kind;
      if (await trySlot(slot, true)) return;
      if (eligible(true)) channel?.postMessage("yield");
    } catch (error) {
      // Storage policy can expose navigator.locks but deny requests.
      if (error instanceof DOMException && error.name === "SecurityError") locks = undefined;
      else console.warn("Unable to acquire Pi Web event stream slot", error);
    } finally {
      checking = false;
      if (!disposed && !suspended) timer = setTimeout(check, focused() ? 250 : 2_000);
    }
  };
  const wake = () => { void check(); };
  const onVisibility = () => {
    if (!focused() && (!locks || (foreground && (!channel || document.visibilityState === "hidden")))) release?.();
    else wake();
  };
  const hide = () => {
    suspended = true;
    clearTimeout(timer);
    release?.();
  };
  const show = () => { suspended = false; wake(); };
  if (channel) channel.onmessage = () => { if (foreground && !focused()) release?.(); };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", wake);
  window.addEventListener("blur", onVisibility);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);
  wake();
  return () => {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", wake);
    window.removeEventListener("blur", onVisibility);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", show);
    release?.();
    channel?.close();
  };
}

// Track only the actual socket. A yield invalidates even a ready handshake:
// the connection owner must resume through `connected` and read missed state.
export function agentEventSource(create: () => EventSource): AgentEventSourceLike {
  let current: EventSource | undefined;
  let closed = false;
  const proxy: AgentEventSourceLike = {
    get readyState() { return closed ? 2 : current?.readyState ?? 0; },
    onmessage: null,
    onerror: null,
    close() { closed = true; cancel(); },
  };
  const cancel = reserveStream("agent", () => {
    const source = create();
    current = source;
    source.onmessage = (event) => proxy.onmessage?.(event);
    source.onerror = (event) => proxy.onerror?.(event);
    return () => {
      current = undefined;
      source.onmessage = source.onerror = null;
      source.close();
      if (!closed) proxy.onerror?.(new Event("error"));
    };
  });
  return proxy;
}
