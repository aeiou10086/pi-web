import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./web-push.ts");
}

const { createWebPushNotifier, localeText } = await loadSubject();

function makeEnvironment({
  initialState = null,
  errorFor = () => null,
} = {}) {
  let state = initialState;
  let saved = null;
  const sent = [];

  const env = {
    send: async (subscription, payload, vapidKeys) => {
      sent.push({ subscription, payload, vapidKeys });
      const error = errorFor(subscription);
      if (error) throw error;
    },
    loadState: () => state,
    saveState: (s) => { saved = s; },
    generateVapidKeys: () => ({ publicKey: "pub-key", privateKey: "priv-key" }),
  };

  return {
    notifier: createWebPushNotifier(env),
    sent,
    getSaved: () => saved,
  };
}

const SUB_EN = {
  endpoint: "https://push.example.com/en",
  keys: { p256dh: "p256dh-en", auth: "auth-en" },
  locale: "en",
};
const SUB_ZH = {
  endpoint: "https://push.example.com/zh",
  keys: { p256dh: "p256dh-zh", auth: "auth-zh" },
  locale: "zh-CN",
};

test("generates and persists VAPID keys when no state exists", () => {
  const { notifier, getSaved } = makeEnvironment();

  assert.equal(notifier.getVapidPublicKey(), "pub-key");
  assert.deepEqual(getSaved(), {
    vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" },
    subscriptions: [],
  });
});

test("reuses persisted VAPID keys", () => {
  const { notifier } = makeEnvironment({
    initialState: {
      vapidKeys: { publicKey: "persisted-pub", privateKey: "persisted-priv" },
      subscriptions: [],
    },
  });

  assert.equal(notifier.getVapidPublicKey(), "persisted-pub");
});

test("addSubscription upserts by endpoint and persists", () => {
  const { notifier, getSaved } = makeEnvironment();

  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);
  notifier.addSubscription({ ...SUB_EN, locale: "zh-CN" });

  const saved = getSaved();
  assert.equal(saved.subscriptions.length, 2);
  const updated = saved.subscriptions.find((s) => s.endpoint === SUB_EN.endpoint);
  assert.equal(updated.locale, "zh-CN");
});

test("addSubscription persists even after getVapidPublicKey already saved", () => {
  const { notifier, getSaved } = makeEnvironment();

  notifier.getVapidPublicKey(); // first save
  notifier.addSubscription(SUB_EN);

  assert.equal(getSaved().subscriptions.length, 1);
});

test("notifySessionComplete sends localized payloads with the session name", async () => {
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  await notifier.notifySessionComplete("session-1", "My session");

  assert.equal(sent.length, 2);
  const en = sent.find((s) => s.subscription.endpoint === SUB_EN.endpoint);
  const zh = sent.find((s) => s.subscription.endpoint === SUB_ZH.endpoint);
  assert.deepEqual(JSON.parse(en.payload), {
    title: "My session",
    body: "Task finished.",
    url: "/?session=session-1",
    tag: "pi-session-complete:session-1",
  });
  assert.deepEqual(JSON.parse(zh.payload), {
    title: "My session",
    body: "任务已完成。",
    url: "/?session=session-1",
    tag: "pi-session-complete:session-1",
  });
});

test("notifySessionComplete falls back to the localized generic title", async () => {
  const { notifier, sent } = makeEnvironment();
  notifier.addSubscription(SUB_ZH);

  await notifier.notifySessionComplete("unknown-session");

  assert.deepEqual(JSON.parse(sent[0].payload), {
    title: "任务完成",
    body: "任务已完成。",
    url: "/?session=unknown-session",
    tag: "pi-session-complete:unknown-session",
  });
});

test("notifySessionComplete prunes subscriptions dropped by the push service", async () => {
  const { notifier, sent, getSaved } = makeEnvironment({
    errorFor: (subscription) => subscription.endpoint === SUB_ZH.endpoint ? { statusCode: 410 } : null,
  });
  notifier.addSubscription(SUB_EN);
  notifier.addSubscription(SUB_ZH);

  await notifier.notifySessionComplete("session-1");

  assert.equal(sent.length, 2);
  const saved = getSaved();
  assert.deepEqual(saved.subscriptions.map((s) => s.endpoint), [SUB_EN.endpoint]);
});

test("persisted duplicate endpoints deliver once, using the latest registration", async () => {
  const { notifier, sent } = makeEnvironment({ initialState: {
    vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" },
    subscriptions: [SUB_EN, { ...SUB_EN, locale: "zh-TW" }],
  } });
  await notifier.notifySessionComplete("one/two");
  assert.equal(sent.length, 1);
  const payload = JSON.parse(sent[0].payload);
  assert.equal(payload.title, "工作階段已完成");
  assert.equal(payload.url, "/?session=one%2Ftwo");
  assert.equal(payload.tag, "pi-session-complete:one/two");
});

test("production adapter gates reads, subscription and delivery on the live role and config", async () => {
  const env = {};
  const api = {};
  const sent = [];
  let reads = 0;
  let writes = 0;
  let state = { vapidKeys: { publicKey: "pub", privateKey: "priv" }, subscriptions: [SUB_EN] };
  const mocks = {
    fs: { readFileSync: () => { reads++; return JSON.stringify(state); } },
    path: { join: () => "synthetic" },
    "./session-reader": { getAgentDir: () => "" },
    "./atomic-file": { writePrivateFileAtomicSync: (_, body) => { writes++; state = JSON.parse(body); } },
    "./i18n/messages/en": { enLocale: { messages: {} } },
    "./i18n/registry": { getLocalePlugin: () => undefined },
    "web-push": { default: { sendNotification: async ({ endpoint }) => sent.push(endpoint) } },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("./web-push.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  runInNewContext(outputText, { exports: api, process: { env }, require: (id) => mocks[id] });
  async function disabled() {
    assert.equal(await api.getVapidPublicKey(), "");
    await api.addSubscription(SUB_ZH);
    await api.notifySessionComplete("one");
  }
  await disabled();
  env.PIWEB_ROLE = "staging";
  await disabled();
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  assert.equal(sent.length, 0);
  env.PIWEB_ROLE = "prod";
  assert.equal(await api.getVapidPublicKey(), "pub");
  await api.addSubscription(SUB_ZH);
  await api.notifySessionComplete("one");
  assert.deepEqual(sent, [SUB_EN.endpoint, SUB_ZH.endpoint]);
  state = null;
  await disabled();
  assert.equal(writes, 1);
  assert.equal(sent.length, 2);
});

test("localeText falls back to English for unknown locales", () => {
  assert.equal(localeText("zh-TW", "taskFinished"), "任務已完成。");
  assert.equal(localeText("zh-TW", "sessionComplete"), "工作階段已完成");
  assert.equal(localeText("zh-CN", "taskFinished"), "任务已完成。");
  assert.equal(localeText("ja", "taskFinished"), "Task finished.");
  assert.equal(localeText("en", "sessionComplete"), "Session complete");
});

test("push requests immediate delivery with a long TTL", async () => {
  const { PUSH_OPTIONS } = await loadSubject();

  // iOS may defer non-high-urgency pushes to an arbitrary later window.
  assert.equal(PUSH_OPTIONS.urgency, "high");
  assert.equal(PUSH_OPTIONS.TTL, 2419200);
});

test("vapidSubject defaults to a valid https URL, not mailto:localhost", async () => {
  const { vapidSubject } = await loadSubject();
  const subject = vapidSubject();
  assert.doesNotMatch(subject, /@localhost$/);
  assert.ok(subject.startsWith("https://") || subject.startsWith("mailto:"), subject);
});
