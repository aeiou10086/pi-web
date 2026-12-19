import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import ts from "typescript";

// Each page gets a separate module, but the same origin's locks and yield channel.
const load = new Function("exports", "require", "navigator", "window", "document", "BroadcastChannel",
  ts.transpile(readFileSync(new URL("./stream-budget.ts", import.meta.url), "utf8"), {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  }));

function origin(t, mode = "locks") {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const held = new Set();
  const channels = new Set();
  const active = new Set();
  const starts = [];
  let peak = 0;
  const locks = {
    async request(key, options, callback) {
      if (mode === "denied") throw new DOMException("Denied", "SecurityError");
      assert.deepEqual(options, { ifAvailable: true });
      const slot = key.split(":").at(-1);
      if (held.has(slot)) return callback(null);
      held.add(slot);
      try {
        await locks.beforeGrant?.(slot);
        return await callback({ name: key });
      } finally {
        held.delete(slot);
      }
    },
  };
  class Channel {
    constructor() { channels.add(this); }
    close() { channels.delete(this); }
    postMessage(data) {
      for (const other of channels) if (other !== this) other.onmessage?.({ data });
    }
  }
  function page(focused = true, protocol = "http/1.1") {
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused });
    const api = {};
    load(api, () => ({ readHttpProtocol: () => protocol }), mode === "none" ? {} : { locks }, window, document, Channel);
    function start(name) {
      starts.push(name);
      active.add(name);
      peak = Math.max(peak, active.size);
      return () => assert.ok(active.delete(name), `stopped ${name} twice`);
    }
    return {
      ...api,
      chat: (name) => api.agentEventSource(() => ({ readyState: 1, close: start(name) })),
      open: (kind, name) => api.reserveStream(kind, () => start(name)),
      focus(value) {
        focused = value;
        window.dispatchEvent(new Event(value ? "focus" : "blur"));
      },
      dispatch: (name) => window.dispatchEvent(new Event(name)),
    };
  }
  async function wait(ms = 0) {
    await flush();
    for (let n = 0; n < ms; n += 250) {
      t.mock.timers.tick(250);
      await flush();
    }
  }
  async function fillShared() {
    const background = page(false);
    const first = background.open("agent", "background chat");
    const second = background.open("panel", "background panel");
    await wait();
    assert.deepEqual(held, new Set(["0", "1"]));
    return () => { first(); second(); };
  }
  return { page, wait, fillShared, held, locks, active, starts, async done(limit) {
    await wait(2_000);
    assert.ok(peak <= limit, `peak ${peak} exceeded ${limit}`);
    assert.equal(active.size, 0);
    assert.equal(held.size, 0);
    assert.equal(channels.size, 0);
  } };
}

test("closing the side chat gives the terminal a slot without reconnecting the main chat", async (t) => {
  const o = origin(t);
  const clear = await o.fillShared();
  const tab = o.page();
  const side = tab.open("agent", "side");
  await o.wait();
  const main = tab.chat("main");
  let errors = 0;
  main.onerror = () => { errors++; };
  await o.wait();
  assert.equal(o.active.size, 4);
  side();
  await o.wait(250);
  const terminal = tab.open("panel", "terminal");
  await o.wait(250);
  assert.ok(o.active.has("terminal"));
  await o.wait(65_000);
  assert.ok(o.active.has("terminal"));
  assert.equal(main.readyState, 1);
  assert.equal(errors, 0, "a permit transfer is not a lost handshake");
  assert.deepEqual(o.starts.slice(2), ["side", "main", "terminal"]);
  terminal();
  await o.wait();
  assert.deepEqual(o.held, new Set(["0", "1", "agent"]));
  main.close();
  clear();
  await o.done(4);
});

for (const mode of ["locks", "none", "denied"]) {
  test(`${mode}: a waiting panel never evicts either chat; the next focused page gets both slots`, async (t) => {
    const o = origin(t, mode);
    const clear = mode === "locks" ? await o.fillShared() : () => {};
    const tab = o.page();
    const side = tab.open("agent", "side");
    await o.wait(500);
    const main = tab.open("agent", "main");
    await o.wait(500);
    const panel = tab.open("panel", "terminal");
    await o.wait(2_000);
    assert.ok(o.active.has("side") && o.active.has("main") && !o.active.has("terminal"));
    side();
    await o.wait(500);
    assert.ok(o.active.has("terminal") && o.active.has("main"));
    const extra = tab.open("panel", "extra");
    await o.wait(2_000);
    assert.ok(!o.active.has("extra"));
    const next = o.page(false);
    const nextAgent = next.open("agent", "next chat");
    const nextPanel = next.open("panel", "next panel");
    tab.focus(false);
    next.focus(true);
    await o.wait(1_000);
    assert.ok(o.active.has("next chat") && o.active.has("next panel"));
    assert.ok(!o.active.has("main") && !o.active.has("terminal"));
    assert.deepEqual(o.starts.slice(-5), ["side", "main", "terminal", "next chat", "next panel"]);
    main(); panel(); extra(); nextAgent(); nextPanel(); clear();
    await o.done(mode === "locks" ? 4 : 2);
  });
}

test("successive borrowers can inherit the same lock; a real panel never moves", async (t) => {
  const o = origin(t);
  const clear = await o.fillShared();
  const tab = o.page();
  let current = tab.open("agent", "first");
  await o.wait();
  for (const name of ["second", "third"]) {
    const next = tab.open("agent", name);
    await o.wait();
    assert.ok(o.active.has(name));
    current();
    await o.wait();
    assert.deepEqual(o.held, new Set(["0", "1", "agent"]));
    current = next;
  }
  const borrower = tab.open("agent", "fourth");
  await o.wait();
  borrower(); // Reverse order: only the borrowed slot goes away.
  await o.wait();
  const panel = tab.open("panel", "terminal");
  await o.wait();
  current();
  await o.wait(500);
  assert.deepEqual(o.held, new Set(["0", "1", "panel"]));
  assert.ok(o.active.has("terminal"));
  assert.deepEqual(o.starts.slice(2), ["first", "second", "third", "fourth", "terminal"]);
  panel(); clear();
  await o.done(4);
});

test("a failed start releases both the local reservation and the Web Lock", async (t) => {
  const o = origin(t);
  const clear = await o.fillShared();
  const tab = o.page();
  const warning = t.mock.method(console, "warn", () => {});
  const failed = tab.reserveStream("agent", () => { throw new Error("fixture"); });
  await o.wait();
  failed();
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(o.held, new Set(["0", "1"]));
  const main = tab.open("agent", "main");
  await o.wait();
  assert.ok(o.active.has("main"));
  assert.deepEqual(o.held, new Set(["0", "1", "agent"]));
  main(); clear();
  await o.done(4);
});

test("confirmed h2 and h3 bypass the H1 pool", async (t) => {
  const o = origin(t);
  for (const protocol of ["h2", "h3"]) {
    const tab = o.page(false, protocol);
    const close = Array.from({ length: 5 }, (_, i) => tab.open("agent", `${protocol}-${i}`));
    assert.equal(o.active.size, 5);
    assert.equal(o.held.size, 0);
    close.forEach((cancel) => cancel());
  }
  await o.done(5);
});

test("a late panel grant cannot strand a borrower after the agent was released", async (t) => {
  const o = origin(t);
  const clear = await o.fillShared();
  const tab = o.page();
  const side = tab.open("agent", "side");
  await o.wait();
  const gate = Promise.withResolvers();
  o.locks.beforeGrant = (slot) => slot === "panel" ? gate.promise : undefined;
  const main = tab.open("agent", "main");
  await o.wait();
  assert.ok(o.held.has("panel"));
  side();
  gate.resolve();
  await o.wait(500);
  assert.deepEqual(o.held, new Set(["0", "1", "agent"]));
  assert.deepEqual(o.starts.slice(2), ["side", "main"]);
  main(); clear();
  await o.done(4);
});

test("pagehide and disposal release transferred and in-flight locks, including waiters", async (t) => {
  const o = origin(t);
  const clear = await o.fillShared();
  const tab = o.page();
  const side = tab.open("agent", "side");
  await o.wait();
  const main = tab.open("agent", "main");
  await o.wait();
  side();
  await o.wait();
  const gate = Promise.withResolvers();
  o.locks.beforeGrant = () => gate.promise;
  const panel = tab.open("panel", "terminal");
  await o.wait();
  assert.ok(o.held.has("panel"));
  tab.dispatch("pagehide");
  panel();
  gate.resolve();
  await o.wait(2_000);
  assert.deepEqual(o.held, new Set(["0", "1"]));
  tab.dispatch("pageshow");
  await o.wait(500);
  assert.deepEqual(o.starts.slice(2), ["side", "main", "main"]);
  main(); clear();
  await o.done(4);
});
