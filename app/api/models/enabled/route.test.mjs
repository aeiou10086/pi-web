import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = realpathSync(await mkdtemp(join(tmpdir(), "pi-web-model-scope-")));
const cwd = join(root, "project");
const agentDir = join(root, "agent");
await mkdir(cwd);
await mkdir(agentDir);
const settings = join(agentDir, "settings.json");
const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
after(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { allowFileRoot } = await jiti.import("@/lib/file-access");
const { trustProject } = await jiti.import("@/lib/project-trust");
const { PUT: save } = await jiti.import("../../models-config/route.ts");
const { GET: list } = await jiti.import("../route.ts");
const { PUT: edit } = await jiti.import("./route.ts");
allowFileRoot(cwd);

const provider = (...ids) => ({
  baseUrl: "https://synthetic.invalid/v1", apiKey: "fixture", api: "openai-completions", models: ids.map((id) => ({ id })),
});
const put = (route, body) => route(new Request("http://localhost/", { method: "PUT", body: JSON.stringify(body) }));
async function saveModels(providers) {
  const response = await put(save, { providers });
  assert.equal(response.status, 200, await response.text());
}
async function scope(body) {
  const response = await put(edit, { cwd, ...body });
  const view = await response.json();
  assert.equal(response.status, 200, view.error);
  return view;
}
async function models() {
  const response = await list(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`));
  const data = await response.json();
  assert.equal(response.status, 200, data.error);
  assert.equal(data.modelError, undefined);
  return data;
}
const setScope = (enabledModels) => writeFile(settings, JSON.stringify({ theme: "dark", enabledModels }));
const onDisk = async () => JSON.parse(await readFile(settings, "utf8"));

test("deleting the sole scoped custom model removes its pinned entry, not just the banner", async () => {
  await setScope(["relay/nested/fast:high"]);
  await saveModels({ relay: provider("nested/fast", "slow") });
  assert.equal((await models()).isScoped, true);
  await saveModels({ relay: provider("slow") });
  // A list read between the two requests must not survive a successful resync.
  assert.deepEqual((await models()).modelScopeWarnings, ['No models match pattern "relay/nested/fast:high"']);
  const view = await scope({ op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "nested/fast" }] });
  assert.equal(view.patterns, null);
  assert.deepEqual(await onDisk(), { theme: "dark" });
  assert.equal((await models()).modelScopeWarnings, undefined);
});

test("deleting fast does not transfer its scope or pin to fast-v2, even across a provider rename", async () => {
  for (const sole of [true, false]) {
    await setScope(sole ? ["relay/fast:high"] : ["relay/fast:high", "relay/slow"]);
    await saveModels({ relay: provider("fast", "fast-v2", "slow") });
    assert.deepEqual((await models()).thinkingLevelPins, { "relay/fast": "high" });
    const name = sole ? "relay" : "renamed";
    await saveModels({ [name]: provider("fast-v2", "slow") });
    const view = await scope({ op: "resync", renames: sole ? [] : [{ from: "relay", to: name }],
      deletedModels: [{ provider: "relay", id: "fast" }] });
    assert.deepEqual(view.patterns, sole ? null : ["renamed/slow"]);
    assert.deepEqual((await onDisk()).enabledModels, view.patterns ?? undefined);
    assert.ok(view.providers.every((p) => p.models.every((m) => !m.thinkingPin)));
    const after = await models();
    assert.equal(after.isScoped, !sole);
    assert.deepEqual(after.modelList.map((m) => m.id), sole ? ["fast-v2", "slow"] : ["slow"]);
    assert.deepEqual(after.thinkingLevelPins, {});
  }
});

test("a deletion leaves a handwritten glob intact even if it now covers all available models", async () => {
  await setScope(["relay/fast:high", "relay/fast*"]);
  await saveModels({ relay: provider("fast", "fast-v2") });
  await saveModels({ relay: provider("fast-v2") });
  const view = await scope({ op: "resync", renames: [], fullyEnabled: ["relay"],
    deletedModels: [{ provider: "relay", id: "fast" }] });
  assert.deepEqual(view.patterns, ["relay/fast*"]);
  assert.deepEqual((await models()).thinkingLevelPins, {});
});

test("a formerly exhaustive glob is not permission to include a new slow model", async () => {
  const offline = { ...provider("one"), apiKey: undefined };
  for (const extra of [[], ["offline/*"]]) {
    await setScope(["relay/fast:high", "relay/fast*", ...extra]);
    await saveModels({ relay: provider("fast", "fast-v2"), offline });
    await saveModels({ relay: provider("fast-v2", "slow"), offline });
    const view = await scope({ op: "resync", renames: [], fullyEnabled: ["relay"],
      deletedModels: [{ provider: "relay", id: "fast" }] });
    assert.deepEqual(view.patterns, ["relay/fast*", ...extra]);
    assert.deepEqual((await onDisk()).enabledModels, view.patterns);
    const after = await models();
    assert.deepEqual(after.modelList.map((m) => m.id), ["fast-v2"]);
    assert.deepEqual(after.thinkingLevelPins, {});
  }
});

test("an explicit pin on a narrow glob stays on its own matches and not on a newly added slow model", async () => {
  await setScope(["relay/fast:high", "relay/fast*:low", "other/one"]);
  const other = provider("one");
  await saveModels({ relay: provider("fast", "fast-v2"), other });
  await saveModels({ relay: provider("fast-v2", "slow"), other });
  const view = await scope({ op: "resync", renames: [], fullyEnabled: ["relay", "other"],
    deletedModels: [{ provider: "relay", id: "fast" }] });
  assert.deepEqual(view.patterns, ["relay/fast*:low", "other/one"]);
  const after = await models();
  assert.deepEqual(after.modelList.map((m) => m.id), ["fast-v2", "one"]);
  assert.deepEqual(after.thinkingLevelPins, { "relay/fast-v2": "low" });
});

test("repairing another provider's whole-provider glob does not erase a filter even at full coverage", async () => {
  await setScope(["relay/fast:high", "relay/fast*", "other/*"]);
  await saveModels({ relay: provider("fast", "fast-v2"), other: provider("one") });
  const other = provider("one", "nested/new");
  await saveModels({ relay: provider("fast-v2"), other });
  const view = await scope({ op: "resync", renames: [], fullyEnabled: ["relay", "other"],
    deletedModels: [{ provider: "relay", id: "fast" }] });
  assert.ok(view.patterns?.includes("relay/fast*"));
  assert.equal(view.enabledTotal, 3);
  await saveModels({ relay: provider("fast-v2", "slow"), other });
  assert.deepEqual((await models()).modelList.map((m) => m.id), ["fast-v2", "one", "nested/new"]);
});

test("restoring a whole-provider switch must not add models of a provider with a longer slash prefix", async () => {
  await setScope(["relay/*"]);
  await saveModels({ relay: provider("one"), "relay/team": provider("slow") });
  const view = await scope({ op: "resync", renames: [], fullyEnabled: ["relay"] });
  assert.deepEqual(view.patterns, ["relay/*"]);
  assert.deepEqual((await models()).modelList.map((m) => m.id), ["one"]);
});

test("bare pinned ids follow the remaining offline owner, never an available fuzzy replacement", async () => {
  const offline = { ...provider("fast"), apiKey: undefined };
  await setScope(["fast:high", "relay/slow"]);
  await saveModels({ relay: provider("fast", "fast-v2", "slow"), offline });
  assert.deepEqual((await models()).thinkingLevelPins, { "relay/fast": "high" });
  const relay = provider("fast-v2", "slow");
  await saveModels({ relay, offline });
  const view = await scope({ op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "fast" }] });
  assert.deepEqual((await onDisk()).enabledModels, ["offline/fast:high", "relay/slow"]);
  assert.deepEqual(view.stalePatterns, ["offline/fast:high"]);
  assert.equal(view.enabledTotal, 1);
  const after = await models();
  assert.deepEqual(after.modelList.map((m) => m.id), ["slow"]);
  assert.deepEqual(after.thinkingLevelPins, {});

  await saveModels({ relay, offline: provider("fast") });
  const restored = await models();
  assert.deepEqual(restored.modelList.map((m) => `${m.provider}/${m.id}`), ["offline/fast", "relay/slow"]);
  assert.deepEqual(restored.thinkingLevelPins, { "offline/fast": "high" });
  assert.equal(restored.modelScopeWarnings, undefined);
});

test("an offline owner's generated pin cannot select another provider's nested id of the same spelling", async () => {
  const offline = { ...provider("fast", "fast-v2"), apiKey: undefined };
  const remaining = ["offline/fast", "offline/fast-v2", "fast-v2", "slow"];
  await setScope(["fast:high", "relay/slow:low"]);
  await saveModels({ relay: provider("fast", ...remaining), offline });
  assert.deepEqual((await models()).thinkingLevelPins, { "relay/fast": "high", "relay/slow": "low" });

  const relay = provider(...remaining);
  await saveModels({ relay, offline });
  const view = await scope({ op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "fast" }] });
  const after = await models();
  assert.deepEqual(after.thinkingLevelPins, { "relay/slow": "low" });
  assert.deepEqual(after.modelList.map((m) => m.id), ["slow"]);
  assert.equal(view.enabledTotal, 1);
  const [saved] = (await onDisk()).enabledModels;
  assert.deepEqual(view.stalePatterns, [saved]);

  await saveModels({ relay, offline: provider("fast", "fast-v2") });
  const restored = await models();
  assert.deepEqual(restored.modelList.map((m) => [m.provider, m.id]), [["offline", "fast"], ["relay", "slow"]]);
  assert.deepEqual(restored.thinkingLevelPins, { "offline/fast": "high", "relay/slow": "low" });
  assert.equal(restored.modelScopeWarnings, undefined);
});

test("SDK whitespace around the provider slash cannot move a deleted pin to another model", async () => {
  for (const pattern of ["relay/ fast:high", " relay  /  fast:high ", "RELAY /fast:high"]) {
    await setScope([pattern, "relay/fast-v2:low", "relay/slow"]);
    await saveModels({ relay: provider("fast", "fast-v2", "slow") });
    assert.equal((await models()).thinkingLevelPins["relay/fast"], "high");
    await saveModels({ relay: provider("fast-v2", "slow") });
    const view = await scope({ op: "resync", renames: [], fullyEnabled: ["relay"],
      deletedModels: [{ provider: "relay", id: "fast" }] });
    assert.deepEqual(view.patterns, ["relay/fast-v2:low", "relay/slow"]);
    assert.deepEqual((await models()).thinkingLevelPins, { "relay/fast-v2": "low" });
  }
});

test("an unavailable provider keeps its exact entries and globs when a different provider deletes fast", async () => {
  const offline = { ...provider("fast"), apiKey: undefined };
  const kept = ["offline/fast:low", "offline/*", "relay/fas?:low", "relay/slow"];
  await setScope(["relay/fast:high", ...kept]);
  await saveModels({ relay: provider("fast", "fast-v2", "slow"), offline });
  await saveModels({ relay: provider("fast-v2", "slow"), offline });
  const view = await scope({ op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "fast" }] });
  assert.deepEqual(view.patterns, kept);
  assert.deepEqual(view.stalePatterns, kept.slice(0, 3));
  assert.deepEqual((await models()).modelList.map((m) => m.id), ["slow"]);
});

test("only patterns lost to deletions are retired; partial globs, pins, renames and genuine errors survive", async () => {
  await setScope(["gone/**:low", "relay/one", "relay/two:high", "relay/*", "typo-model", "signed-out/*", "gone/*:bogus"]);
  await saveModels({ relay: provider("one", "two"), gone: provider("a/b") });
  await saveModels({ relay: provider("three") });
  const view = await scope({ op: "resync", renames: [], modelRenames: [{ from: "relay/two", to: "relay/three" }],
    deletedModels: [{ provider: "gone", id: "a/b" }, { provider: "relay", id: "one" }], fullyEnabled: ["relay", "gone"] });
  assert.deepEqual(view.patterns, ["relay/three:high", "relay/*", "typo-model", "signed-out/*", "gone/*:bogus"]);
  assert.deepEqual((await onDisk()).enabledModels, view.patterns);
  assert.deepEqual((await models()).modelScopeWarnings, [
    'No models match pattern "typo-model"', 'No models match pattern "gone/*:bogus"',
  ]);
  await scope({ op: "clear" });
  assert.deepEqual(await onDisk(), { theme: "dark" });
  assert.equal((await models()).modelScopeWarnings, undefined);
});

test("a reload sees scope removal outside the panel even within the model cache TTL", async () => {
  await setScope(["missing-one"]);
  await saveModels({ relay: provider("one") });
  assert.deepEqual((await models()).modelScopeWarnings, ['No models match pattern "missing-one"']);
  await setScope([]);
  assert.equal((await models()).modelScopeWarnings, undefined);
  await setScope(["missing-two"]);
  assert.deepEqual((await models()).modelScopeWarnings, ['No models match pattern "missing-two"']);
  await setScope(undefined);
  await scope({ op: "clear" });
  assert.equal((await models()).modelScopeWarnings, undefined);
});

test("resync cannot claim success for unreadable settings", async () => {
  const body = { cwd, op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "fast" }] };
  await saveModels({ relay: provider("fast-v2") });
  await writeFile(settings, "{ bad json");
  const unreadable = await put(edit, body);
  assert.equal(unreadable.ok, false);
  assert.equal(await readFile(settings, "utf8"), "{ bad json");
});

test("resync refuses to rewrite scope from an incomplete catalog", async () => {
  const body = { cwd, op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "fast" }] };
  await setScope(["relay/fast:high"]);
  await saveModels({ relay: { models: [{ id: "fast-v2" }] } }); // Custom provider without a URL/API.
  const incomplete = await put(edit, body);
  assert.equal(incomplete.ok, false);
  assert.match((await incomplete.json()).error, /relay/);
  assert.deepEqual((await onDisk()).enabledModels, ["relay/fast:high"]);
});

test("a trusted project scope stays authoritative and read-only", async () => {
  await saveModels({ relay: provider("one-v2") });
  await setScope(["relay/one"]);
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["project-missing"] }));
  trustProject(cwd, agentDir);
  const response = await put(edit, { cwd, op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "one" }] });
  assert.equal(response.status, 409);
  assert.deepEqual((await onDisk()).enabledModels, ["relay/one"]);
  assert.deepEqual((await models()).modelScopeWarnings, ['No models match pattern "project-missing"']);
});
