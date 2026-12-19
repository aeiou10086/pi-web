import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import webpush from "web-push";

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
  keys: { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") },
  locale: "en",
};
const SUB_ZH = {
  endpoint: "https://push.example.com/zh",
  keys: { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: Buffer.alloc(16, 2).toString("base64url") },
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

test("a malformed notifier store is not deduplicated, replaced or acknowledged", async () => {
  for (const subscriptions of [null, [null], [SUB_EN, { ...SUB_ZH, keys: null }]]) {
    const { notifier, getSaved, sent } = makeEnvironment({ initialState: {
      vapidKeys: { publicKey: "pub-key", privateKey: "priv-key" }, subscriptions,
    } });
    assert.equal(notifier.getVapidPublicKey(), "");
    assert.equal(notifier.addSubscription(SUB_ZH), false);
    await notifier.notifySessionComplete("one");
    assert.equal(getSaved(), null);
    assert.deepEqual(sent, []);
  }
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

// The library also pads the rare private scalar with leading zero bytes.
const syntheticKeys = () => webpush.generateVAPIDKeys();

function adapter() {
  const env = {};
  const api = {};
  const sent = [];
  let reads = 0;
  let writes = 0;
  const config = { state: { vapidKeys: syntheticKeys(), subscriptions: [SUB_EN] } };
  const mocks = {
    "node:crypto": process.getBuiltinModule("node:crypto"),
    fs: { readFileSync: () => { reads++; config.onRead?.(reads); return JSON.stringify(config.state); } },
    path: { join: () => "synthetic" },
    "./session-reader": { getAgentDir: () => "" },
    "./atomic-file": { writePrivateFileAtomicSync: (_, body) => { writes++; config.state = JSON.parse(body); } },
    "./i18n/messages/en": { enLocale: { messages: {} } },
    "./i18n/registry": { getLocalePlugin: () => undefined },
    "web-push": { default: { sendNotification: async ({ endpoint }) => { sent.push(endpoint); await config.onSend?.(); } } },
  };
  function load(file, exports) {
    const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    runInNewContext(outputText, { exports, process: { env }, Buffer, Response, URL, require: (id) => mocks[id] });
  }
  load("./web-push.ts", api);
  mocks["@/lib/web-push"] = api;
  mocks["@/lib/i18n/registry"] = mocks["./i18n/registry"];
  const route = {};
  load("../app/api/push/subscribe/route.ts", route);
  const register = (publicKey, subscription = SUB_ZH) => route.POST({ json: async () => ({ subscription, publicKey }) });
  return { env, api, config, sent, register, get reads() { return reads; }, get writes() { return writes; } };
}

test("production adapter gates reads, subscription and delivery on the live role and config", async () => {
  const b = adapter();
  const { env, api, config, sent } = b;
  const { publicKey } = config.state.vapidKeys;
  async function disabled() {
    assert.equal(await api.getVapidPublicKey(), "");
    await api.addSubscription(SUB_ZH, publicKey);
    await api.notifySessionComplete("one");
  }
  await disabled();
  env.PIWEB_ROLE = "staging";
  await disabled();
  assert.equal(b.reads, 0);
  assert.equal(b.writes, 0);
  assert.equal(sent.length, 0);
  env.PIWEB_ROLE = "prod";
  assert.equal(await api.getVapidPublicKey(), publicKey);
  await api.addSubscription(SUB_ZH, publicKey);
  await api.notifySessionComplete("one");
  assert.deepEqual(sent, [SUB_EN.endpoint, SUB_ZH.endpoint]);
  config.state = null;
  await disabled();
  assert.equal(b.writes, 1);
  assert.equal(sent.length, 2);
});

test("subscribe cannot report success after configuration disappears or rotates between GET and POST", async () => {
  const b = adapter();
  b.env.PIWEB_ROLE = "prod";
  const before = await b.api.getVapidPublicKey();
  const rotated = { vapidKeys: syntheticKeys(), subscriptions: [] };
  for (const state of [rotated, null]) {
    b.config.state = state;
    assert.equal((await b.register(before)).ok, false);
    assert.equal(b.writes, 0);
  }
  b.config.state = rotated;
  assert.equal((await b.register(rotated.vapidKeys.publicKey)).ok, true);
  assert.equal(b.writes, 1);
  assert.equal(b.config.state.subscriptions.length, 1);
});

test("revalidating an unchanged subscription keeps one endpoint and avoids a redundant write", async () => {
  const b = adapter();
  b.env.PIWEB_ROLE = "prod";
  const publicKey = await b.api.getVapidPublicKey();
  assert.equal((await b.register(undefined)).status, 400);
  assert.equal((await b.register(publicKey)).ok, true);
  b.config.state.subscriptions.reverse();
  assert.equal((await b.register(publicKey)).ok, true);
  assert.equal(b.writes, 1);
  await b.api.notifySessionComplete("one");
  assert.deepEqual(b.sent, [SUB_ZH.endpoint, SUB_EN.endpoint]);
});

test("an old client must refresh, never register against an assumed current key", async () => {
  const b = adapter();
  b.env.PIWEB_ROLE = "prod";
  for (const key of [undefined, null, "", "  "]) {
    const response = await b.register(key);
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.match(error, /publicKey/);
    assert.match(error, /refresh|reload/i);
  }
  assert.equal(b.reads, 0);
  assert.equal(b.writes, 0);
});

test("one malformed persisted subscription disables the whole snapshot without sending or rewriting", async () => {
  const b = adapter();
  b.env.PIWEB_ROLE = "prod";
  const publicKey = await b.api.getVapidPublicKey();
  for (const invalid of [null, 1, {}, { ...SUB_ZH, locale: null }, { ...SUB_ZH, locale: "  " },
    { ...SUB_ZH, endpoint: "http://example.test" }, { ...SUB_ZH, endpoint: "https://" },
    { ...SUB_ZH, keys: null }, { ...SUB_ZH, keys: { ...SUB_ZH.keys, auth: " " } },
    { ...SUB_ZH, keys: { ...SUB_ZH.keys, p256dh: "bad" } },
    { ...SUB_ZH, keys: { ...SUB_ZH.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") } }]) {
    b.config.state.subscriptions = [SUB_EN, invalid];
    assert.equal(await b.api.getVapidPublicKey(), "");
    assert.equal((await b.register(publicKey)).status, 409);
    await b.api.notifySessionComplete("one");
  }
  assert.equal(b.writes, 0);
  assert.deepEqual(b.sent, []);
  b.config.state.subscriptions = [SUB_EN];
  assert.equal((await b.register(publicKey)).status, 200);
});

test("invalid POST records cannot poison the next configuration read", async () => {
  const b = adapter();
  b.env.PIWEB_ROLE = "prod";
  const publicKey = await b.api.getVapidPublicKey();
  for (const invalid of [null, { ...SUB_ZH, endpoint: "https://" }, { ...SUB_ZH, keys: null },
    { ...SUB_ZH, keys: { ...SUB_ZH.keys, auth: "invalid" } }, { ...SUB_ZH, keys: { ...SUB_ZH.keys, p256dh: "bad" } }]) {
    assert.equal((await b.register(publicKey, invalid)).status, 400);
    assert.equal(await b.api.addSubscription(invalid, publicKey), false);
  }
  assert.equal(b.writes, 0);
  assert.equal(await b.api.getVapidPublicKey(), publicKey);
});

test("a registration skipped by the final snapshot check does not acknowledge a write", async () => {
  for (const replacement of [null, { vapidKeys: syntheticKeys(), subscriptions: [] }, "malformed"]) {
    const b = adapter();
    b.env.PIWEB_ROLE = "prod";
    const { publicKey } = b.config.state.vapidKeys;
    b.config.onRead = (reads) => {
      if (reads !== 2) return;
      if (replacement === "malformed") b.config.state.subscriptions.push(null);
      else b.config.state = replacement;
    };
    assert.equal((await b.register(publicKey)).status, 409);
    assert.equal(b.writes, 0);
  }
});

test("an unusable or mismatched key pair disables registration and delivery without rewriting state", async () => {
  const b = adapter();
  b.env.PIWEB_ROLE = "prod";
  const publicKey = await b.api.getVapidPublicKey();
  for (const privateKey of [syntheticKeys().privateKey, "invalid", ""]) {
    b.config.state.vapidKeys.privateKey = privateKey;
    assert.equal(await b.api.getVapidPublicKey(), "");
    await b.api.notifySessionComplete("one");
    assert.equal((await b.register(publicKey)).ok, false);
  }
  assert.equal(b.writes, 0);
  assert.deepEqual(b.sent, []);
});

test("a key rotation or revocation during delivery skips remaining endpoints and stale 410 writes", async () => {
  for (const replacement of [null, { vapidKeys: syntheticKeys(), subscriptions: [SUB_ZH] }]) {
    const b = adapter();
    b.env.PIWEB_ROLE = "prod";
    b.config.state.subscriptions.push(SUB_ZH);
    b.config.onSend = () => { b.config.state = replacement; throw { statusCode: 410 }; };
    await b.api.notifySessionComplete("one");
    assert.deepEqual(b.sent, [SUB_EN.endpoint]);
    assert.equal(b.writes, 0);
    assert.equal(b.config.state, replacement);
  }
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
