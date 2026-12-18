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
  saveState: (state: PushStateFile) => void;
  generateVapidKeys: () => PushStateFile["vapidKeys"];
}

export interface WebPushNotifier {
  getVapidPublicKey: () => string;
  addSubscription: (subscription: PushSubscriptionRecord) => void;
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

// prod and staging use the same Next build. An empty key keeps the browser
// from subscribing when push has not been provisioned for this instance.
function configuredState(): PushStateFile | null {
  if (process.env.PIWEB_ROLE !== "prod") return null;
  try {
    const state: PushStateFile = JSON.parse(readFileSync(stateFilePath(), "utf8"));
    const keys = state.vapidKeys;
    if (typeof keys?.publicKey !== "string" || !keys.publicKey.trim()
      || typeof keys.privateKey !== "string" || !keys.privateKey.trim() || !Array.isArray(state.subscriptions)) return null;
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
      if (JSON.stringify(configuredState()) !== snapshot) return;
      writePrivateFileAtomicSync(stateFilePath(), JSON.stringify(state));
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
  const state: PushStateFile = (() => {
    const loaded = environment.loadState();
    if (loaded?.vapidKeys?.publicKey && loaded.vapidKeys.privateKey) {
      // Older files may contain repeated registrations; the newest endpoint wins.
      const unique = new Map(loaded.subscriptions.map((s) => [s.endpoint, s]));
      return { ...loaded, subscriptions: [...unique.values()] };
    }
    return { vapidKeys: environment.generateVapidKeys(), subscriptions: [] };
  })();
  const saveState = () => {
    environment.saveState(state);
  };

  return {
    getVapidPublicKey() {
      saveState();
      return state.vapidKeys.publicKey;
    },
    addSubscription(subscription) {
      state.subscriptions = [
        ...state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint),
        subscription,
      ];
      saveState();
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

export async function addSubscription(subscription: PushSubscriptionRecord): Promise<void> {
  const state = configuredState();
  if (state) createWebPushNotifier(getDefaultEnvironment(state)).addSubscription(subscription);
}

export async function notifySessionComplete(sessionId: string, sessionName?: string): Promise<void> {
  const state = configuredState();
  if (!state?.subscriptions.length) return;
  await createWebPushNotifier(getDefaultEnvironment(state)).notifySessionComplete(sessionId, sessionName);
}
