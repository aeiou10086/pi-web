import { createECDH, ECDH } from "node:crypto";
import { readFileSync } from "fs";
import { join } from "path";
import webpush from "web-push";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { enLocale } from "./i18n/messages/en";
import { getLocalePlugin } from "./i18n/registry";
import { getAgentDir } from "./session-reader";

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  locale: string;
}

interface PushStateFile {
  vapidKeys: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
}

interface WebPushEnvironment {
  send: (
    subscription: PushSubscriptionRecord,
    payload: string,
    vapidKeys: PushStateFile["vapidKeys"],
  ) => Promise<void>;
  loadState: () => PushStateFile | null;
  /** False when the live configuration no longer matches the snapshot. */
  saveState: (state: PushStateFile) => boolean | void;
  generateVapidKeys: () => PushStateFile["vapidKeys"];
}

export interface WebPushNotifier {
  getVapidPublicKey: () => string;
  addSubscription: (subscription: PushSubscriptionRecord) => boolean;
  /** `sessionName` titles the notification; without one it reads "Session complete". */
  notifySessionComplete: (sessionId: string, sessionName?: string) => Promise<void>;
}

function stateFilePath(): string {
  return join(getAgentDir(), "web-push.json");
}

/**
 * VAPID subject must be a valid `mailto:` or `https:` URL. Apple's push
 * service rejects requests whose subject is not a syntactically valid URL
 * (e.g. the previously used `mailto:pi-web@localhost`, which Apple answers
 * with 403 BadJwtToken), so default to the project homepage and let operators
 * override it via PI_WEB_PUSH_SUBJECT.
 */
export function vapidSubject(): string {
  const configured = process.env.PI_WEB_PUSH_SUBJECT?.trim();
  if (configured) return configured;
  return "https://github.com/agegr/pi-web";
}

// Ask the push service to deliver immediately. Lower urgencies let idle
// devices (especially iOS) defer delivery to an arbitrary later window.
export const PUSH_OPTIONS = { TTL: 2419200, urgency: "high" as const };

// Validate browser input and persisted records alike. A bad registration must
// not poison the next read, and a bad file must not be silently rewritten.
export function isPushSubscription(value: unknown): value is Pick<PushSubscriptionRecord, "endpoint" | "keys"> {
  if (!value || typeof value !== "object") return false;
  const { endpoint, keys } = value as Partial<PushSubscriptionRecord>;
  if (typeof endpoint !== "string" || !/^https:\/\/\S+$/.test(endpoint) || !URL.canParse(endpoint)) return false;
  if (typeof keys?.p256dh !== "string" || typeof keys.auth !== "string") return false;
  // PushSubscription.toJSON() encodes a 16-byte auth secret and an uncompressed P-256 point.
  if (keys.auth.length !== 22 || Buffer.from(keys.auth, "base64url").toString("base64url") !== keys.auth
    || keys.p256dh.length !== 87) return false;
  try {
    return ECDH.convertKey(keys.p256dh, "prime256v1", "base64url", "base64url") === keys.p256dh;
  } catch {
    return false;
  }
}

function isSubscriptionRecord(value: unknown): value is PushSubscriptionRecord {
  return isPushSubscription(value) && "locale" in value && typeof value.locale === "string" && !!value.locale.trim();
}

function isPushStateFile(state: PushStateFile | null): state is PushStateFile {
  const keys = state?.vapidKeys;
  return typeof keys?.publicKey === "string" && !!keys.publicKey.trim()
    && typeof keys.privateKey === "string" && !!keys.privateKey.trim()
    && Array.isArray(state?.subscriptions) && state.subscriptions.every(isSubscriptionRecord);
}

// prod and staging use the same Next build. An empty key keeps the browser
// from subscribing when push has not been provisioned for this instance.
function configuredState(): PushStateFile | null {
  if (process.env.PIWEB_ROLE !== "prod") return null;
  try {
    const state = JSON.parse(readFileSync(stateFilePath(), "utf8"));
    if (!isPushStateFile(state)) return null;
    const keys = state.vapidKeys;
    if (!/^[\w-]{43}$/.test(keys.privateKey)) return null;
    // Publishing half of a rotated pair would let registration succeed but make delivery impossible.
    const curve = createECDH("prime256v1");
    curve.setPrivateKey(Buffer.from(keys.privateKey, "base64url"));
    if (curve.getPublicKey().toString("base64url") !== keys.publicKey) return null;
    return state;
  } catch {
    return null;
  }
}

function getDefaultEnvironment(initial: PushStateFile): WebPushEnvironment {
  const snapshot = JSON.stringify(initial);
  return {
    async send(subscription, payload, vapidKeys) {
      const current = configuredState();
      if (!current || current.vapidKeys.publicKey !== vapidKeys.publicKey || current.vapidKeys.privateKey !== vapidKeys.privateKey
        || !current.subscriptions.some((s) => s.endpoint === subscription.endpoint
          && s.keys.p256dh === subscription.keys.p256dh && s.keys.auth === subscription.keys.auth)) return;
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        payload,
        {
          vapidDetails: {
            subject: vapidSubject(),
            publicKey: vapidKeys.publicKey,
            privateKey: vapidKeys.privateKey,
          },
          TTL: PUSH_OPTIONS.TTL,
          urgency: PUSH_OPTIONS.urgency,
        },
      );
    },
    loadState: () => initial,
    saveState(state) {
      // A late 410 must not overwrite a concurrent registration or a key rotation.
      if (JSON.stringify(configuredState()) !== snapshot) return false;
      const next = JSON.stringify(state);
      if (next !== snapshot) writePrivateFileAtomicSync(stateFilePath(), next);
      return true;
    },
    generateVapidKeys: () => webpush.generateVAPIDKeys(),
  };
}

function pushStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Locale lookup for push payloads. The browser reports its UI locale when it
 * subscribes; unknown locales fall back to English.
 */
export function localeText(locale: string, key: "sessionComplete" | "taskFinished"): string {
  const localized = getLocalePlugin(locale)?.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
  if (localized) return localized;
  const message = enLocale.messages[key === "sessionComplete" ? "i18n.sessionComplete" : "i18n.taskFinished"];
  return message ?? (key === "sessionComplete" ? "Session complete" : "Task finished.");
}

export function createWebPushNotifier(environment: WebPushEnvironment): WebPushNotifier {
  const loaded = environment.loadState();
  if (loaded !== null && !isPushStateFile(loaded)) {
    return { getVapidPublicKey: () => "", addSubscription: () => false, notifySessionComplete: async () => {} };
  }
  // Older files may contain repeated registrations; the newest endpoint wins.
  const unique = new Map(loaded?.subscriptions.map((s) => [s.endpoint, s]));
  const state: PushStateFile = {
    ...loaded,
    vapidKeys: loaded?.vapidKeys ?? environment.generateVapidKeys(),
    subscriptions: [...unique.values()],
  };
  const saveState = () => environment.saveState(state) !== false;

  return {
    getVapidPublicKey() {
      saveState();
      return state.vapidKeys.publicKey;
    },
    addSubscription(subscription) {
      if (!isSubscriptionRecord(subscription)) return false;
      const index = state.subscriptions.findIndex((s) => s.endpoint === subscription.endpoint);
      if (index < 0) state.subscriptions.push(subscription);
      else state.subscriptions[index] = subscription;
      return saveState();
    },
    async notifySessionComplete(sessionId, sessionName) {
      if (state.subscriptions.length === 0) return;
      const payloadFor = (locale: string) => ({
        title: sessionName ?? localeText(locale, "sessionComplete"),
        body: localeText(locale, "taskFinished"),
        url: `/?session=${encodeURIComponent(sessionId)}`,
        tag: `pi-session-complete:${sessionId}`,
      });

      let pruned = false;
      for (const subscription of [...state.subscriptions]) {
        try {
          await environment.send(
            subscription,
            JSON.stringify(payloadFor(subscription.locale)),
            state.vapidKeys,
          );
        } catch (error) {
          const statusCode = pushStatusCode(error);
          if (statusCode === 404 || statusCode === 410) {
            state.subscriptions = state.subscriptions.filter((s) => s !== subscription);
            pruned = true;
          }
        }
      }
      if (pruned) saveState();
    },
  };
}

export async function getVapidPublicKey(): Promise<string> {
  return configuredState()?.vapidKeys.publicKey ?? "";
}

export async function addSubscription(subscription: PushSubscriptionRecord, publicKey: string): Promise<boolean> {
  const state = configuredState();
  if (!state || state.vapidKeys.publicKey !== publicKey) return false;
  return createWebPushNotifier(getDefaultEnvironment(state)).addSubscription(subscription);
}

export async function notifySessionComplete(sessionId: string, sessionName?: string): Promise<void> {
  const state = configuredState();
  if (!state?.subscriptions.length) return;
  await createWebPushNotifier(getDefaultEnvironment(state)).notifySessionComplete(sessionId, sessionName);
}
