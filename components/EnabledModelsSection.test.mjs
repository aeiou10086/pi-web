import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import React from "react";
import * as shim from "../hooks/__fixtures__/react-hook-shim.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const {
  enabledModelsBulkActions,
  enabledModelsProviderToggle,
  filterEnabledModels,
  isLastEnabledModel,
  providerBadgeLabel,
} = await jiti.import("./enabled-models-helpers.ts");

const entry = (id, enabled, extra = {}) => ({
  id,
  name: id.toUpperCase(),
  ref: `anthropic/${id}`,
  enabled,
  ...extra,
});

function view(models, overrides = {}) {
  return {
    allEnabled: false,
    patterns: ["anthropic/*"],
    stalePatterns: [],
    enabledTotal: models.filter((model) => model.enabled).length,
    availableTotal: models.length,
    providers: [{
      id: "anthropic",
      name: "Anthropic",
      kind: "builtin",
      enabledCount: models.filter((model) => model.enabled).length,
      models,
    }],
    scope: "global",
    editable: true,
    ...overrides,
  };
}

test("a queued resync waits for the write and notifies open chats even after Settings closes", async (t) => {
  for (const key of ["useState", "useRef", "useCallback", "useEffect"]) t.mock.method(React, key, shim[key]);
  const { useEnabledModels } = await jiti.import("./EnabledModelsSection.tsx");
  const { MODEL_SCOPE_CHANGED } = await jiti.import("@/lib/enabled-models");
  const savedWindow = globalThis.window;
  globalThis.window = new EventTarget();
  t.after(() => { globalThis.window = savedWindow; });
  const requests = [];
  let notifications = 0;
  window.addEventListener(MODEL_SCOPE_CHANGED, () => { notifications++; });
  const reply = () => Response.json(view([entry("one", true)]));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (!init.body) return reply();
    return new Promise((resolve) => requests.push({ body: JSON.parse(init.body), resolve }));
  });
  const step = () => new Promise((resolve) => setImmediate(resolve));
  const hook = shim.renderHook(useEnabledModels, "/project");
  await step();
  hook.flush();
  const deleted = [{ provider: "relay", id: "removed" }];
  hook.result.clearScope();
  const saved = hook.result.resync([], [], deleted);
  hook.unmount();
  await step();
  assert.deepEqual(requests.map((request) => request.body.op), ["clear"]);
  assert.equal(notifications, 0);
  requests[0].resolve(reply());
  await step();
  assert.equal(notifications, 1);
  assert.deepEqual(requests[1].body, { cwd: "/project", op: "resync", renames: [], modelRenames: [],
    fullyEnabled: ["anthropic"], deletedModels: deleted });
  requests[1].resolve(reply());
  await saved;
  assert.equal(notifications, 2);
});

test("retrying a failed repair does not adopt a fuzzy match as a fully enabled provider", async (t) => {
  for (const key of ["useState", "useRef", "useCallback", "useEffect"]) t.mock.method(React, key, shim[key]);
  const { useEnabledModels } = await jiti.import("./EnabledModelsSection.tsx");
  const savedWindow = globalThis.window;
  globalThis.window = new EventTarget();
  t.after(() => { globalThis.window = savedWindow; });
  const writes = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init.body) {
      writes.push(JSON.parse(init.body));
      if (writes.length === 1) return Response.json({ error: "write failed" }, { status: 500 });
    }
    return Response.json(view(writes.length === 0
      ? [entry("fast", true), entry("fast-v2", false), entry("slow", true)]
      : [entry("fast-v2", true), entry("slow", true)]));
  });
  const hook = shim.renderHook(useEnabledModels, "/project");
  t.after(() => hook.unmount());
  const step = () => new Promise((resolve) => setImmediate(resolve));
  await step();
  hook.flush();
  const deleted = [{ provider: "anthropic", id: "fast" }];
  const before = hook.result;
  await assert.rejects(before.resync([], [], deleted), /write failed/);
  hook.flush();
  await step();
  hook.flush();
  assert.equal(hook.result.view.availableTotal, 2);
  assert.equal(hook.result.repairPending, true);
  before.setProvider("other", true);
  hook.result.setModels("other/one", ["other/one"], false);
  hook.result.clearScope();
  hook.result.pruneStale();
  await step();
  assert.equal(writes.length, 1, "no scope edit can overwrite the pending repair");
  hook.rerender("/different-project");
  assert.equal(hook.result.repairContextChanged, true);
  await assert.rejects(hook.result.resync([], [], [], true), /enabledModels/);
  assert.equal(writes.length, 1);
  hook.rerender("/project");
  assert.equal(hook.result.repairContextChanged, false);
  await hook.result.resync([], [], [], true);
  assert.deepEqual(writes[1], writes[0], "retry uses the original deletions as well as the original provider intent");
  assert.deepEqual(writes[1].fullyEnabled, []);
  hook.flush();
  assert.equal(hook.result.repairPending, false);
  await hook.result.resync([], [], []);
  assert.deepEqual(writes[2].fullyEnabled, ["anthropic"]);
  hook.result.setProvider("other", true);
  await step();
  assert.equal(writes[3].op, "provider");
});

test("the filter matches model ids and display names", () => {
  const models = [entry("sonnet", true), entry("opus", false)];
  assert.deepEqual(filterEnabledModels(models, "opu").map((model) => model.id), ["opus"]);
  assert.deepEqual(filterEnabledModels(models, "SONNET").map((model) => model.id), ["sonnet"]);
  assert.equal(filterEnabledModels(models, "   ").length, 2);
});

test("bulk actions only offer the direction that changes something", () => {
  const models = [entry("sonnet", true), entry("opus", false)];
  // Other providers keep models on, so both directions are live here.
  const actions = enabledModelsBulkActions(view(models, { enabledTotal: 4 }), models);
  assert.deepEqual(actions.enableRefs, ["anthropic/opus"]);
  assert.deepEqual(actions.disableRefs, ["anthropic/sonnet"]);
  assert.equal(actions.canEnable, true);
  assert.equal(actions.canDisable, true);

  const allOn = [entry("sonnet", true), entry("opus", true)];
  assert.equal(enabledModelsBulkActions(view(allOn), allOn).canEnable, false);
});

test("a bulk disable that would empty the scope is withheld", () => {
  const models = [entry("sonnet", true), entry("opus", false)];
  const actions = enabledModelsBulkActions(view(models), models);
  assert.equal(actions.canDisable, false);
  assert.deepEqual(actions.disableRefs, ["anthropic/sonnet"]);
});

test("a bulk disable stays available while other providers keep models on", () => {
  const models = [entry("sonnet", true)];
  const scoped = view(models, { enabledTotal: 3, availableTotal: 5 });
  assert.equal(enabledModelsBulkActions(scoped, models).canDisable, true);
});

test("read-only project scope disables both bulk actions", () => {
  const models = [entry("sonnet", true), entry("opus", false)];
  const readOnly = view(models, { scope: "project", editable: false, enabledTotal: 4 });
  const actions = enabledModelsBulkActions(readOnly, models);
  assert.equal(actions.canEnable, false);
  assert.equal(actions.canDisable, false);
});

test("the last enabled model is locked on", () => {
  const models = [entry("sonnet", true), entry("opus", false)];
  const single = view(models);
  assert.equal(isLastEnabledModel(single, models[0]), true);
  assert.equal(isLastEnabledModel(single, models[1]), false);
  assert.equal(isLastEnabledModel(view(models, { enabledTotal: 2 }), models[0]), false);
});

test("the sidebar badge only appears while the selector is narrowed", () => {
  const models = [entry("sonnet", true), entry("opus", false)];
  assert.equal(providerBadgeLabel(view(models), "anthropic"), "1/2");
  assert.equal(providerBadgeLabel(view(models, { allEnabled: true }), "anthropic"), null);
  assert.equal(providerBadgeLabel(view(models), "openai"), null);
  assert.equal(providerBadgeLabel(null, "anthropic"), null);
});

test("the provider switch is on only while every model of the provider is", () => {
  const providerOf = (models, overrides = {}) => {
    const full = view(models, overrides);
    return [full, { ...full.providers[0], kind: "custom" }];
  };

  // Other providers keep models on, so both directions are live here.
  const [allOn, allOnProvider] = providerOf([entry("sonnet", true), entry("opus", true)], { enabledTotal: 4 });
  assert.deepEqual(enabledModelsProviderToggle(allOn, allOnProvider), { checked: true, blocked: false, reason: null });

  // A partial selection reads as off, and one click completes it.
  const [partial, partialProvider] = providerOf([entry("sonnet", true), entry("opus", false)], { enabledTotal: 4 });
  assert.deepEqual(enabledModelsProviderToggle(partial, partialProvider), { checked: false, blocked: false, reason: null });

  const [none, noneProvider] = providerOf([entry("sonnet", false), entry("opus", false)], { enabledTotal: 3 });
  assert.deepEqual(enabledModelsProviderToggle(none, noneProvider), { checked: false, blocked: false, reason: null });
});

test("the provider switch is locked when it would empty the scope or the file is read-only", () => {
  const lockedOn = view([entry("sonnet", true), entry("opus", true)], { enabledTotal: 2 });
  assert.deepEqual(
    enabledModelsProviderToggle(lockedOn, { ...lockedOn.providers[0], kind: "custom" }),
    { checked: true, blocked: true, reason: "last-model" },
  );

  const readOnly = view([entry("sonnet", true), entry("opus", false)], {
    scope: "project",
    editable: false,
    enabledTotal: 4,
  });
  assert.deepEqual(
    enabledModelsProviderToggle(readOnly, { ...readOnly.providers[0], kind: "custom" }),
    { checked: false, blocked: true, reason: "project-scope" },
  );
});
