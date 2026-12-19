import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";
import { getFileName, normalizeFilePathSlashes } from "../lib/file-paths.ts";
import { isAnchoredFile, isRemoteIoPath } from "../lib/remote-io-path.ts";
import { openFileTab, replaceFileTabSources } from "./file-tab-state.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { isSshAnchor } = await jiti.import("../lib/ssh-project.ts");
const { resolveLinkedFilePath } = await jiti.import("../lib/linked-file-open.ts");
const source = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
function between(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}
// Drive the shell's actual callbacks and inspect the props sent to the viewer,
// not just the stored tabs: a render-time fallback used to change their source.
const { outputText } = ts.transpileModule(`
  ${between("const changeFileSources =", "const changeFileWorkspace =")}
  ${between("const handleSessionCreated =", "const deliverSessionNotification =")}
  ${between("const handleSessionDeleted =", "// The explorer moved, renamed or deleted")}
  ${between("const openFileLink =", "const linkedCwd =")}
  const render = (mountedFileTabs, selectedSession) => ${between("mountedFileTabs.map((tab)", "\n          })}")}
  });
  [handleOpenFile, handleSessionCreated, handleSessionDeleted, render, openFileLink];
`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: "jsx" } });

const cwd = "/fixture/remote-workspaces/0123456789abcdef";
const other = "/fixture/remote-workspaces/abcdef0123456789";
function shell(workspace = cwd) {
  const state = {
    tabs: [], fileWorkspaceStatesRef: { current: new Map() },
    fileWorkspaceGenerationRef: { current: 0 }, resolveLinkedFilePath, useRef: (current) => ({ current }),
    effectiveNewSessionCwd: workspace, newSessionDraftKey: "draft", activeNewSessionDraftKeyRef: { current: "draft" },
    selectedSessionRef: { current: null }, activeProjectKeyRef: { current: null },
    isRemoteIoPath, isAnchoredFile, isSshAnchor, getFileName, normalizeFilePathSlashes, openFileTab, replaceFileTabSources,
    useCallback: (fn) => fn, setFileTabs(update) { state.tabs = update(state.tabs); },
    router: { replace() {} }, setRefreshKey() {}, invalidateWorkspaceRestore() {}, hydrateSelectedSession() {},
    setNewSessionCwd() {}, setSelectedSession(session) { state.selection = session; },
    isMobile: false, setActiveFileTabId() {}, setRightPanelOpen() {},
    activeFileTabId: null, rightPanelOpen: true, fileWorkspaceGeneration: 0, explorerRefreshKey: 0,
    viewerCwd: workspace, handleAtMention() {}, FileViewer: "viewer", jsx: (_type, props, child) => child ?? props,
  };
  const [open, promote, remove, render, link] = runInNewContext(outputText, state);
  return { state, open, promote, remove, link, viewer: (selection) => render(state.tabs, selection)[0] };
}

test("only the originating draft and anchor bind an SSH file, once, across A → B → fresh", () => {
  const { state, open, promote, viewer } = shell();
  open(`${cwd}/a`, "a", { sourceSessionId: null });
  open(`${cwd}/linked`, "linked");
  open(`${other}/a`, "a", { sourceSessionId: null });
  open(`${cwd}/pinned`, "pinned", { sourceSessionId: "panel" });
  assert.equal(viewer({ id: "unrelated", cwd }).sourceSessionId, null);
  promote({ id: "other-draft", cwd }, "different");
  assert.equal(state.tabs[0].sourceSessionId, null);
  promote({ id: "A", cwd }, "draft");
  assert.equal(state.tabs[0].sourceDraftKey, undefined);
  assert.equal(state.tabs[0].viewerRevision, 1);
  assert.equal(state.tabs[1].sourceSessionId, "A");
  assert.equal(state.tabs[2].sourceSessionId, null);
  assert.equal(state.tabs[3].sourceSessionId, "panel");
  promote({ id: "late", cwd }, "draft");
  for (const selection of [{ id: "A", cwd }, { id: "B", cwd }, null]) {
    assert.equal(viewer(selection).sourceSessionId, "A");
  }
});

test("a late promotion updates only matching parked tabs, never a reopened file in a newer draft", () => {
  const { state, open, promote } = shell();
  open(`${cwd}/a`, "a", { sourceSessionId: null });
  const parked = state.fileWorkspaceStatesRef.current;
  parked.set("old", { tabs: state.tabs });
  state.newSessionDraftKey = state.activeNewSessionDraftKeyRef.current = "newer";
  open(`${cwd}/a`, "a", { sourceSessionId: null });
  promote({ id: "wrong-workspace", cwd: other }, "draft");
  assert.equal(parked.get("old").tabs[0].sourceSessionId, null);
  promote({ id: "A", cwd }, "draft");
  assert.equal(parked.get("old").tabs[0].sourceSessionId, "A");
  assert.equal(state.tabs[0].sourceSessionId, null);
  assert.equal(state.selection, undefined);
  promote({ id: "B", cwd }, "newer");
  assert.equal(state.tabs[0].sourceSessionId, "B");
});

test("a late same-origin lookup cannot restore a deleted grant when the local tree reopens the file", async (t) => {
  const { state, open, link, remove, viewer } = shell("/repo");
  const lookup = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", (url) => url.startsWith("/api/files/a?")
    ? Promise.resolve(new Response(null, { status: 404 })) : lookup.promise);
  await link("/repo/a", undefined, "gone", "/repo");
  const pending = link("/a", { sameOrigin: true }, "gone", "/repo");
  await Promise.resolve();
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/files/repo/a?type=meta&sessionId=gone");
  remove("gone");
  assert.equal(viewer(null).sourceSessionId, undefined);
  lookup.resolve(new Response(null));
  await pending;
  assert.equal(state.fileWorkspaceGenerationRef.current, 0);
  open("/repo/a", "a");
  assert.equal(state.tabs.length, 1);
  assert.equal(viewer(null).sourceSessionId, undefined);
});

test("deletion cancels only the affected in-flight links, not another source or a failed delete", async (t) => {
  const { state, link, remove } = shell("/repo");
  const lookup = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => lookup.promise);
  const pending = ["one", "two", "valid"].map((name) =>
    link(`/${name}`, { sameOrigin: true }, name === "valid" ? "live" : "child", "/repo"));
  remove("parent", ["parent", "child"]);
  remove("live", []);
  lookup.resolve(new Response(null));
  await Promise.all(pending);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].sourceSessionId, "live");
});

test("deletion expires only confirmed local references, including parked tabs, never an SSH binding", async () => {
  const { state, open, link, remove, viewer } = shell();
  await link("/repo/a", undefined, "gone", "/repo");
  await link("/repo/b", undefined, "valid", "/repo");
  open(`${cwd}/a`, "a", { sourceSessionId: "gone" });
  await link("/absolute/link-from-ssh", undefined, "gone", cwd);
  const parked = state.fileWorkspaceStatesRef.current;
  parked.set("old", { tabs: state.tabs });
  remove("gone", []); // Failed delete or extension shutdown.
  open("/repo/a", "a");
  assert.equal(viewer(null).sourceSessionId, "gone");
  remove("gone");
  open("/repo/a", "a");
  open("/repo/b", "b");
  assert.equal(viewer(null).sourceSessionId, undefined);
  for (const tabs of [state.tabs, parked.get("old").tabs]) {
    assert.equal(tabs[0].sourceSessionId, undefined);
    assert.equal(tabs[0].viewerRevision, 1);
    assert.equal(tabs[1].sourceSessionId, "valid");
    assert.equal(tabs[1].viewerRevision, 0);
    assert.equal(tabs[2].sourceSessionId, "gone");
    assert.equal(tabs[3].sourceSessionId, "gone");
  }
});
