/** Permission stays with the UI; unsupported browsers keep in-page notifications. */
type RegistrationResult = "registered" | "unavailable" | "unverified" | "changed";
let active: { locale: string; result: Promise<RegistrationResult>; registered: Promise<boolean> } | undefined;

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

function matchesKey(subscription: PushSubscription, key: Uint8Array): boolean {
  try {
    const previous = subscription.options?.applicationServerKey;
    if (!previous || !key.length) return false;
    // DataView requires a real buffer, including one from another browser realm.
    const bytes = new DataView(previous);
    return bytes.byteLength === key.length && key.every((byte, i) => bytes.getUint8(i) === byte);
  } catch {
    return false; // Unreadable options or a detached buffer cannot prove a match.
  }
}

async function subscribe(locale: string): Promise<RegistrationResult> {
  // The server decides at runtime. Do not touch PushManager for a disabled role.
  const config = await fetch("/api/push/config", { cache: "no-store" });
  if (!config.ok) throw new Error(`push/config HTTP ${config.status}`);
  const publicKey = (await config.json())?.publicKey;
  if (typeof publicKey !== "string" || !publicKey.trim()) return "unavailable";
  const key = urlBase64ToUint8Array(publicKey);
  const registration = await navigator.serviceWorker.ready;
  if (Notification.permission !== "granted") return "unavailable";
  const subscription = await registration.pushManager.getSubscription()
    ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  // Never adopt, replace or unsubscribe a subscription of unknown ownership.
  if (!matchesKey(subscription, key)) return "unverified";
  const response = await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON(), locale, publicKey }),
  });
  if (response.status === 409) return "changed";
  if (!response.ok) throw new Error(`push/subscribe HTTP ${response.status}`);
  return "registered";
}

// Settings needs the reason even when it joins AppShell's background registration.
function registration(locale: string) {
  if (!isPushSupported() || Notification.permission !== "granted") return;
  if (active?.locale === locale) return active;
  const result = active
    ? active.result.then(() => subscribe(locale), () => subscribe(locale))
    : subscribe(locale);
  const registered = result.then((status) => {
    if (status === "changed") throw new Error("push/subscribe HTTP 409");
    return status === "registered";
  });
  active = { locale, result, registered };
  // Coalesce only in-flight work: even a successful registration can be revoked.
  const reset = () => { if (active?.result === result) active = undefined; };
  void result.then(reset, reset);
  void registered.catch(() => {}); // Background callers intentionally ignore the promise.
  return active;
}

export function setupPushSubscription(locale: string): Promise<boolean> {
  return registration(locale)?.registered ?? Promise.resolve(false);
}

export function registerPushSubscription(locale: string): Promise<RegistrationResult> {
  return registration(locale)?.result ?? Promise.resolve("unavailable");
}
