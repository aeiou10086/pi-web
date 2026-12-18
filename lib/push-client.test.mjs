import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = ts.transpileModule(readFileSync(new URL("./push-client.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function browser() {
  const calls = { configs: 0, reads: 0, subscriptions: 0, posts: [] };
  const options = { publicKey: "AQID", status: 200, previous: undefined };
  const Notification = { permission: "granted" };
  const pushManager = {
    async getSubscription() { calls.reads++; return options.previous; },
    async subscribe({ applicationServerKey, userVisibleOnly }) {
      calls.subscriptions++;
      assert.deepEqual([...applicationServerKey], [1, 2, 3]);
      assert.equal(userVisibleOnly, true);
      options.previous = {
        options: { applicationServerKey: applicationServerKey.buffer },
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
        return { ok: true, json: async () => ({ publicKey: options.publicKey }) };
      }
      assert.equal(url, "/api/push/subscribe");
      calls.posts.push(JSON.parse(init.body));
      return { ok: options.status === 200, status: options.status };
    },
  });
  return { setup: exports.setupPushSubscription, calls, options, Notification };
}

test("no permission or disabled server never contacts PushManager", async () => {
  const b = browser();
  b.Notification.permission = "default";
  assert.equal(await b.setup("en"), false);
  assert.equal(b.calls.configs, 0);
  b.Notification.permission = "granted";
  b.options.publicKey = "";
  assert.equal(await b.setup("en"), false);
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
  assert.equal(await b.setup("zh-TW"), true);
  assert.equal(b.calls.posts.length, 3);
});

test("never adopt a subscription made with another application key", async () => {
  const b = browser();
  b.options.previous = { options: { applicationServerKey: new Uint8Array([1, 2, 4]).buffer } };
  assert.equal(await b.setup("en"), false);
  assert.equal(b.calls.posts.length, 0);
  assert.equal(b.calls.subscriptions, 0);
});
