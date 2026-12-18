/** Permission stays with the UI; unsupported browsers keep in-page notifications. */
let active: { locale: string; attempt: Promise<boolean> } | undefined;

function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob((value + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

export function isPushSupported(): boolean {
  return typeof window !== "undefined"
    && "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;
}

async function subscribe(locale: string): Promise<boolean> {
  // The server decides at runtime. Do not touch PushManager for a disabled role.
  const config = await fetch("/api/push/config", { cache: "no-store" });
  if (!config.ok) throw new Error(`push/config HTTP ${config.status}`);
  const { publicKey } = await config.json();
  if (typeof publicKey !== "string" || !publicKey.trim()) return false;
  const key = urlBase64ToUint8Array(publicKey);
  const registration = await navigator.serviceWorker.ready;
  if (Notification.permission !== "granted") return false;
  let subscription = await registration.pushManager.getSubscription();
  const previous = subscription?.options?.applicationServerKey;
  if (previous && (previous.byteLength !== key.byteLength || !new Uint8Array(previous).every((b, i) => b === key[i]))) {
    // Never adopt or unsubscribe another application's subscription.
    return false;
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }
  const response = await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON(), locale }),
  });
  if (!response.ok) throw new Error(`push/subscribe HTTP ${response.status}`);
  return true;
}

// Return the handled promise itself, not an async wrapper: background calls in
// AppShell ignore it, but Settings awaits it and can display a registration error.
export function setupPushSubscription(locale: string): Promise<boolean> {
  if (!isPushSupported() || Notification.permission !== "granted") return Promise.resolve(false);
  if (active?.locale === locale) return active.attempt;
  const attempt = active
    ? active.attempt.then(() => subscribe(locale), () => subscribe(locale))
    : subscribe(locale);
  active = { locale, attempt };
  const reset = () => { if (active?.attempt === attempt) active = undefined; };
  void attempt.then((ok) => { if (!ok) reset(); }, reset);
  return attempt;
}
