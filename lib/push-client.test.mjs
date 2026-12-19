import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = ts.transpileModule(readFileSync(new URL("./push-client.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function browser() {
  const calls = { configs: 0, reads: 0, subscriptions: 0, unsubscribes: 0, posts: [] };
  const options = { publicKey: "AQID", status: 200, previous: undefined };
  const Notification = { permission: "granted" };
  const pushManager = {
    async getSubscription() { calls.reads++; return options.previous; },
    async subscribe({ applicationServerKey, userVisibleOnly }) {
      calls.subscriptions++;
      assert.deepEqual([...applicationServerKey], [...Buffer.from(options.publicKey, "base64url")]);
      assert.equal(userVisibleOnly, true);
      options.previous = {
        options: { applicationServerKey: applicationServerKey.buffer },
        unsubscribe: async () => { calls.unsubscribes++; },
        toJSON: () => ({ endpoint: "synthetic" }),
      };
      return options.previous;
    },
  };
  const exports = {};
  runInNewContext(source, {
    exports, atob, window: { Notification, PushManager: {} }, Notification,
    navigator: { serviceWorker: { ready: Promise.resolve({ pushManager }) } },
    async fetch(url, init) {
      if (url === "/api/push/config") {
        calls.configs++;
        assert.equal(init.cache, "no-store");
        return { ok: true, json: async () => options.config === undefined ? { publicKey: options.publicKey } : options.config };
      }
      assert.equal(url, "/api/push/subscribe");
      calls.posts.push(JSON.parse(init.body));
      return { ok: options.status === 200, status: options.status };
    },
  });
  return { setup: exports.setupPushSubscription, register: exports.registerPushSubscription, calls, options, Notification };
}

test("no permission or disabled server never contacts PushManager", async () => {
  const b = browser();
  b.Notification.permission = "default";
  assert.equal(await b.setup("en"), false);
  assert.equal(b.calls.configs, 0);
  b.Notification.permission = "granted";
  b.options.publicKey = "";
  assert.equal(await b.setup("en"), false);
  for (const config of [null, {}, { publicKey: null }, { publicKey: " " }]) {
    b.options.config = config;
    assert.equal(await b.register("en"), "unavailable");
  }
  assert.equal(b.calls.reads, 0);
  assert.equal(b.calls.posts.length, 0);
});

test("one subscription per concurrent grant; registration failure is retryable, locale updates in order", async () => {
  const b = browser();
  b.options.status = 503;
  const first = b.setup("en");
  assert.equal(b.setup("en"), first);
  await assert.rejects(first, /503/);
  b.options.status = 200;
  assert.deepEqual(await Promise.all([b.setup("en"), b.setup("en"), b.setup("zh-TW")]), [true, true, true]);
  assert.equal(b.calls.subscriptions, 1);
  assert.deepEqual(b.calls.posts.map((post) => post.locale), ["en", "en", "zh-TW"]);
  assert.equal(b.calls.posts.length, 3);
});

test("a fresh registration rechecks configuration, subscription and persistence after success", async () => {
  const b = browser();
  assert.equal(await b.setup("zh-CN"), true);
  b.options.publicKey = "";
  assert.equal(await b.setup("zh-CN"), false);
  assert.equal(b.calls.reads, 1);
  b.options.publicKey = "AQIE";
  assert.equal(await b.setup("zh-CN"), false);
  assert.equal(b.calls.posts.length, 1);
  b.options.publicKey = "AQID";
  assert.equal(await b.setup("zh-CN"), true);
  b.options.status = 409;
  await assert.rejects(b.setup("zh-CN"), /409/);
  b.options.status = 200;
  assert.equal(await b.setup("zh-CN"), true);
  assert.equal(b.calls.configs, 6);
  assert.equal(b.calls.subscriptions, 1);
  assert.deepEqual(b.calls.posts.map((p) => p.publicKey), Array(4).fill("AQID"));
});

test("unverifiable subscriptions are left untouched, even when Settings joins a background attempt", async () => {
  for (const options of [undefined, {}, { applicationServerKey: null }, { applicationServerKey: new ArrayBuffer(0) },
    { applicationServerKey: { byteLength: 3 } }, { get applicationServerKey() { throw Error("unreadable"); } }]) {
    const b = browser();
    b.options.previous = {
      options,
      unsubscribe: async () => { b.calls.unsubscribes++; },
      toJSON: () => ({ endpoint: "unknown" }),
    };
    const background = b.setup("en");
    assert.equal(await b.register("en"), "unverified");
    assert.equal(await background, false);
    assert.deepEqual(b.calls, { configs: 1, reads: 1, subscriptions: 0, unsubscribes: 0, posts: [] });
  }
});

test("a rotated key requires a manual reset; only a fresh subscription registers under the new key", async () => {
  const b = browser();
  assert.equal(await b.setup("en"), true);
  b.options.publicKey = "AQIE";
  assert.equal(await b.register("en"), "unverified");
  assert.equal(await b.setup("en"), false);
  assert.equal(b.calls.posts.length, 1);
  assert.equal(b.calls.subscriptions, 1);
  assert.equal(b.calls.unsubscribes, 0);
  b.options.previous = null; // User reset the site's subscription in the browser.
  assert.equal(await b.register("en"), "registered");
  assert.deepEqual(b.calls.posts.map((p) => p.publicKey), ["AQID", "AQIE"]);
  assert.equal(b.calls.subscriptions, 2);
  b.options.status = 409;
  assert.equal(await b.register("en"), "changed");
  b.options.publicKey = "";
  assert.equal(await b.register("en"), "unavailable");
});

test("never adopt a subscription made with another application key", async () => {
  const b = browser();
  b.options.previous = { options: { applicationServerKey: new Uint8Array([1, 2, 4]).buffer } };
  assert.equal(await b.setup("en"), false);
  assert.equal(b.calls.posts.length, 0);
  assert.equal(b.calls.subscriptions, 0);
});
