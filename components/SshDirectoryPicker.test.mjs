import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "../hooks/__fixtures__/react-hook-shim.mjs";

const shim = fileURLToPath(new URL("../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true, alias: { "react/jsx-runtime": fileURLToPath(import.meta.resolve("react/jsx-runtime")), react: shim } });
const { SshDirectoryPicker } = await jiti.import("./SshDirectoryPicker.tsx");

function nodes(element) {
  if (Array.isArray(element)) return element.flatMap(nodes);
  if (!element?.props) return [];
  return [element, ...nodes(element.props.children)];
}

async function picker(t, endpoints) {
  const requests = [];
  const answers = [{ endpoints }];
  const picks = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    requests.push([url, init.method ?? "GET", init.body && JSON.parse(init.body)]);
    const answer = await answers.shift();
    return Response.json(answer, { status: answer.error ? 400 : 200 });
  });
  const hook = renderHook(SshDirectoryPicker, { t: (key) => key, onSelect: (target) => picks.push(target) });
  t.after(() => hook.unmount());
  async function settle() {
    await new Promise((resolve) => setImmediate(resolve));
    hook.flush();
  }
  await settle();
  const all = (type) => nodes(hook.result).filter((node) => node.type === type).map((node) => node.props);
  return { hook, requests, answers, picks, settle, all, submit: () => hook.result.props.onSubmit({ preventDefault() {} }) };
}

const command = "ssh Ada@example.test";
const cwd = "/agent/remote-workspaces/0011223344556677";
const projectKey = "remote:ssh:example.test:22:Ada:/srv/project";
const remote = { anchorDir: cwd, workspaceKey: projectKey, cwd: "/srv/project" };

test("SSH endpoint browse, child navigation and validation use one destination; only the anchor leaves the picker", async (t) => {
  const endpoint = { key: "Ada@example.test:22", sshCommand: command, remoteCwd: "/srv" };
  const { hook, requests, answers, picks, settle, all, submit } = await picker(t, [endpoint]);
  all("select")[0].onChange({ target: { value: "0" } });
  hook.flush();
  answers.push({ path: "/srv", parentPath: "/", directories: [{ name: "project", path: remote.cwd }] });
  all("button").find((b) => b.children === "directoryPicker.go").onClick();
  await settle();
  answers.push({ path: remote.cwd, parentPath: "/srv", directories: [] });
  all("button").at(-1).onClick();
  await settle();
  answers.push({ remote });
  submit();
  await settle();
  assert.deepEqual(requests, [
    ["/api/remote/endpoints", "GET", undefined],
    ["/api/remote/browse", "POST", { command, path: "/srv" }],
    ["/api/remote/browse", "POST", { command, path: remote.cwd }],
    ["/api/remote/validate", "POST", { command, cwd: remote.cwd }],
  ]);
  assert.deepEqual(picks, [{ cwd, projectRoot: cwd, projectKey }]);
});

test("manual destination: server error stays visible and Cancel ignores a late success", async (t) => {
  const { hook, requests, answers, picks, settle, all, submit } = await picker(t, []);
  for (const [i, value] of [[0, "alias"], [1, "example.test"], [2, "Ada"], [3, "22"], [5, remote.cwd]]) {
    all("input")[i].onChange({ target: { value } });
    hook.flush();
  }
  answers.push({ error: "offline" });
  submit();
  await settle();
  assert.deepEqual(requests[1], ["/api/remote/validate", "POST", { host: "example.test", port: 22, username: "Ada", alias: "", identityFile: "", cwd: remote.cwd }]);
  assert.ok(all("div").some((div) => div.role === "alert" && div.children === "offline"));
  answers.push({ remote });
  submit();
  hook.unmount();
  await settle();
  assert.deepEqual(picks, []);
});
