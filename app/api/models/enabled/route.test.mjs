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

test("a trusted project scope stays authoritative and read-only", async () => {
  await setScope(["relay/one"]);
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["project-missing"] }));
  trustProject(cwd, agentDir);
  const response = await put(edit, { cwd, op: "resync", renames: [], deletedModels: [{ provider: "relay", id: "one" }] });
  assert.equal(response.status, 409);
  assert.deepEqual((await onDisk()).enabledModels, ["relay/one"]);
  assert.deepEqual((await models()).modelScopeWarnings, ['No models match pattern "project-missing"']);
});
