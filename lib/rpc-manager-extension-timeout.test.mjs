import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { resolveExtensionUiTimeoutMs } = await jiti.import("./extension-ui-host.ts");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(t) {
  const inner = {
    sessionId: "extension-timeout-test",
    isStreaming: false, isCompacting: false, isBashRunning: false, isIdle: true,
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {}, abort() {} },
    abortRetry() {}, abortCompaction() {}, dispose() {},
    clearQueue: () => ({ steering: [], followUp: [] }),
    extensionRunner: {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  return { wrapper, ui: wrapper.ui.createExtensionUiContext(), events };
}

test("dialog timeout configuration is bounded and zero disables the default", () => {
  for (const value of ["", "  ", "abc", "-1", "Infinity", "2147483648"]) {
    assert.equal(resolveExtensionUiTimeoutMs(value), 60_000);
  }
  assert.equal(resolveExtensionUiTimeoutMs("30000"), 30_000);
  assert.equal(resolveExtensionUiTimeoutMs("0"), 0);
});

test("only blocking dialogs get a default expiry; expiry closes and forgets each request", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const saved = process.env;
  process.env = { ...saved, PI_WEB_EXTENSION_UI_TIMEOUT_MS: "" };
  t.after(() => { process.env = saved; });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const answers = [ui.select("Choose", ["A"]), ui.confirm("Continue?", "", { timeout: 0 }),
    ui.input("Value"), ui.editor("Edit", "initial", { timeout: -1 })];
  const requests = events.filter((event) => event.type === "extension_ui_request");
  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.timeout, 60_000);
    assert.equal(request.expiresAt, 60_100);
  }
  t.mock.timers.tick(60_000);
  assert.deepEqual(await Promise.all(answers), [undefined, false, undefined, undefined]);
  assert.equal(wrapper.ui.pendingUiRequests.size, 0);
  assert.equal(wrapper.ui.pendingUiResponses.size, 0);
  assert.deepEqual(events.filter((event) => event.type === "extension_ui_closed").map((event) => event.id),
    requests.map((request) => request.id));
});

test("a configured deadline applies to missing timeouts but not explicit longer ones", async (t) => {
  const { ui, events } = setup(t);
  const saved = process.env;
  process.env = { ...saved, PI_WEB_EXTENSION_UI_TIMEOUT_MS: "250" };
  t.after(() => { process.env = saved; });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100 });
  const input = ui.input("Value");
  const confirmation = ui.confirm("Continue?", "", { timeout: 500 });
  assert.deepEqual(events.filter((e) => e.type === "extension_ui_request").map((e) => e.expiresAt), [350, 600]);
  t.mock.timers.tick(250);
  assert.equal(await input, undefined);
  t.mock.timers.tick(250);
  assert.equal(await confirmation, false);
});

test("disabled default leaves a dialog answerable and preserves explicit deadlines", async (t) => {
  const { wrapper, ui, events } = setup(t);
  const saved = process.env;
  process.env = { ...saved, PI_WEB_EXTENSION_UI_TIMEOUT_MS: "0" };
  t.after(() => { process.env = saved; });
  const pending = ui.input("Value");
  const request = events.at(-1);
  assert.equal(request.expiresAt, undefined);
  wrapper.ui.resolveExtensionUiResponse({ type: "extension_ui_response", id: request.id, value: "ok" });
  assert.equal(await pending, "ok");
  assert.equal(await ui.confirm("Continue?", "", { timeout: 20 }), false);
});

// A setTimeout of more than 2^31 - 1 ms fires after 1 ms instead of waiting.
for (const timeout of [Infinity, Number.MAX_SAFE_INTEGER, 30 * 24 * 60 * 60 * 1000, -1]) {
  test(`a dialog with timeout ${timeout} stays open as in pi's TUI`, async (t) => {
    const { wrapper, ui, events } = setup(t);
    let answer;
    ui.confirm("Run it?", "rm -rf", { timeout }).then((value) => { answer = value; });
    await wait(60);
    assert.equal(answer, undefined, "the dialog was answered by its default without a person");
    const request = events.find((event) => event.method === "confirm");
    assert.ok(request);
    wrapper.ui.resolveExtensionUiResponse({ type: "extension_ui_response", id: request.id, confirmed: true });
    await wait(5);
    assert.equal(answer, true);
  });
}

test("a short timeout still answers with the default", async (t) => {
  const { ui } = setup(t);
  assert.equal(await ui.confirm("Run it?", "x", { timeout: 20 }), false);
});
