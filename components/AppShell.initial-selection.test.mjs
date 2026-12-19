import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createJiti } from "jiti";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: {
  react: fileURLToPath(new URL("../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url)),
} });
const { useInitialSession } = await jiti.import("@/hooks/useInitialSession");
const navigation = await jiti.import("@/lib/initial-navigation");
const ssh = await jiti.import("@/lib/ssh-project");
const { isRemoteIoPath } = await jiti.import("@/lib/remote-io-path");
const { hasInitialSessionRoute } = await jiti.import("@/lib/initial-session");
const { workspaceKeyOf } = await jiti.import("@/lib/workspace-memory");
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const start = source.indexOf("  // sessionStorage is empty during SSR.");
const end = source.indexOf("  // Global keyboard shortcuts", start);
assert.ok(start > 0 && end > start);
const block = source.slice(start, end) + source.slice(source.indexOf("  const handleInitialRestoreDone ="), source.indexOf("  const handleSessionDeleted ="));
const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const selectionBlock = sidebar.slice(sidebar.indexOf("  const { initialRow, restoredRef } = useInitialSession"), sidebar.indexOf("  /** Resolve both display root"));
const selectInitial = new Function("useInitialSession", `return function({ initialSessionId, allSessions, onSelectSession, setSelectedCwd, onInitialRestoreDone, canCommitInitialSelection }) {
  const selectedCwd = null, selectedCwdProp = null, selectedSessionId = null, skipInitialProjectSelection = false;
  const loading = false, initialSessionLinked = false, recentProjects = [{ root: "/repo" }];
  ${stripTypeScriptTypes(selectionBlock)}
}`)(useInitialSession);
const remembered = { id: "remembered", cwd: "/repo/branch", projectKey: "/repo" };
const anchor = "/fixture/remote-workspaces/0123456789abcdef";
const remoteKey = "remote:ssh:build.example:22:dev:/repo";

// Execute AppShell's effects and handlers together, without mounting a page or
// reading browser storage. Navigation and router writes are separate like Next's.
function shell(t, { search = "", tab = null, rows = [remembered], fetch, last = remembered.id } = {}) {
  const urls = [];
  const state = vm.createContext({
    ...hooks, ...navigation, ...ssh, isRemoteIoPath, hasInitialSessionRoute, workspaceKeyOf,
    AbortController, URLSearchParams, crypto: globalThis.crypto,
    window: { location: { pathname: "/pi/", search } }, router: { replace: (url) => urls.push(url) },
    fetch: fetch ?? (() => assert.fail("unexpected fetch")),
    getLastOpenSession: () => last, clearLastOpen() { last = null; }, getTabOpen: () => tab,
    clearTabOpenSession(id) { if (tab?.sessionId === id) tab = null; },
    setTabOpenSession() {}, setTabOpenNewSession() {}, setLastOpenSession() {},
    changeFileWorkspace() {}, noteSessionNavigation() {}, rekeyDraft() {}, getDraft: () => null,
    parkedNewSessionDraftKey: (cwd) => `parked:${cwd}`,
    activeProjectKeyRef: { current: null }, activeNewSessionDraftKeyRef: { current: null },
    sessionCatalog: rows, activeCwd: null, selectedSession: null, newSessionCwd: null, isMobile: true,
    initialNavigation: navigation.getInitialNavigation(new URLSearchParams(search)),
    initialSessionRestored: false, sessionKey: 0,
  });
  for (const [setter] of block.matchAll(/\bset[A-Z]\w*(?=\()/g)) {
    if (state[setter]) continue;
    const key = setter[3].toLowerCase() + setter.slice(4);
    state[setter] = (value) => { state[key] = typeof value === "function" ? value(state[key]) : value; };
  }
  const render = vm.runInContext(stripTypeScriptTypes(`() => {
    const initialLinkedSessionId = linkedSessionId(initialNavigation);
    ${block}
    return { handleCwdChange, handleSelectSession, handleNewSession, handleInitialRestoreDone, canCommitInitialSelection };
  }`), state);
  const h = hooks.renderHook(render);
  t.after(() => h.unmount());
  return { state, urls, h };
}

function restoringTab(t, options) {
  const pending = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url.split("?")[0]);
    if (url.startsWith("/api/sessions/remembered?")) return pending.promise;
    assert.ok(url.startsWith("/api/sessions/newer?"));
    return Response.json({ sessionId: "newer", info: { id: "newer", cwd: "/newer" }, treeFormat: "summary", tree: [], context: { messages: [] } });
  });
  const app = shell(t, { tab: { kind: "session", sessionId: remembered.id }, ...options });
  const { h, state } = app;
  h.rerender();
  const cwds = [];
  const child = hooks.renderHook(() => selectInitial({
    initialSessionId: state.initialNavigation.sessionId, allSessions: state.sessionCatalog,
    onSelectSession: h.result.handleSelectSession, onInitialRestoreDone: h.result.handleInitialRestoreDone,
    canCommitInitialSelection: h.result.canCommitInitialSelection, setSelectedCwd: (cwd) => cwds.push(cwd),
  }));
  t.after(() => child.unmount());
  async function commit() {
    await new Promise((resolve) => setImmediate(resolve));
    child.flush();
    h.rerender();
    child.rerender();
    for (const cwd of cwds.splice(0)) h.result.handleCwdChange(cwd, cwd, cwd);
  }
  return { ...app, pending, commit, requests };
}

for (const last of [remembered.id, "valid"]) {
  test(`a tab's 404 excludes only that id from stale project memory (${last})`, async (t) => {
    const valid = { ...remembered, id: "valid" };
    const { state, urls, pending, commit, requests } = restoringTab(t, { last, rows: [remembered, valid] });
    pending.resolve(new Response(null, { status: 404 }));
    await commit();
    assert.deepEqual(requests, ["/api/sessions/remembered"]);
    assert.equal(state.getTabOpen(), null);
    assert.equal(state.getLastOpenSession("/repo"), last === "valid" ? last : null);
    assert.equal(state.activeCwd, "/repo");
    assert.equal(state.selectedSession, last === "valid" ? valid : null);
    assert.ok(!urls.includes("?session=remembered"));
  });
}

test("a history link arriving before the tab read commits redirects both sidebar and chat", async (t) => {
  const { state, urls, pending, commit, requests } = restoringTab(t);
  await commit();
  state.window.location.search = "?session=newer";
  pending.resolve(Response.json({ sessionId: remembered.id, info: remembered, treeFormat: "summary", tree: [], context: { messages: [] } }));
  await commit();
  await commit();
  assert.deepEqual(urls, []);
  assert.deepEqual(requests, ["/api/sessions/remembered", "/api/sessions/newer"]);
  assert.equal(state.selectedSession?.id, "newer");
  assert.equal(state.activeCwd, "/newer");
});

test("a synchronous workspace restore leaves the selected session in the URL", (t) => {
  const { state, urls, h } = shell(t);
  h.result.handleCwdChange("/repo", "/repo", "/repo");
  assert.equal(state.selectedSession, remembered);
  assert.deepEqual(urls, ["?session=remembered"]);
});

test("a late workspace lookup cannot replace a newer explicit URL", async (t) => {
  const pending = Promise.withResolvers();
  const { state, urls, h } = shell(t, { rows: [], fetch: () => pending.promise });
  h.result.handleCwdChange("/repo", "/repo", "/repo");
  state.window.location.search = "?session=explicit";
  pending.resolve(Response.json({ sessions: [remembered] }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.selectedSession, null);
  assert.ok(!urls.includes("?session=remembered"));
});

test("on a bare URL each tab restores its own session rather than shared workspace memory", (t) => {
  for (const id of ["first", "second"]) {
    const { state, h, urls } = shell(t, { tab: { kind: "session", sessionId: id } });
    assert.equal(state.initialNavigation.sessionId, id);
    h.result.handleSelectSession({ ...remembered, id }, true);
    h.rerender();
    h.result.handleCwdChange(remembered.cwd, "/repo", "/repo");
    assert.equal(state.selectedSession.id, id);
    assert.deepEqual(urls, [`?session=${id}`]);
  }
});

test("a manual new composer wins over an in-flight workspace memory lookup", async (t) => {
  const pending = Promise.withResolvers();
  const { state, h, urls } = shell(t, { rows: [], fetch: () => pending.promise });
  h.result.handleCwdChange("/repo", "/repo", "/repo");
  h.result.handleNewSession("draft", "/repo", "/repo");
  pending.resolve(Response.json({ sessions: [remembered] }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.selectedSession, null);
  assert.equal(state.newSessionCwd, "/repo");
  assert.equal(urls.at(-1), "?cwd=%2Frepo");
});

test("an explicit linked session and its cwd synchronization beat both memories", (t) => {
  const { h, state, urls } = shell(t, { search: "?session=explicit", tab: { kind: "session", sessionId: "tab" } });
  assert.equal(state.initialNavigation.sessionId, "explicit");
  h.result.handleSelectSession({ ...remembered, id: "explicit" }, true);
  h.rerender();
  h.result.handleCwdChange(remembered.cwd, "/repo", "/repo");
  assert.equal(state.selectedSession.id, "explicit");
  assert.deepEqual(urls, []);
});

test("leaving a failed explicit cwd does not replay a different tab selection", (t) => {
  const { state, h } = shell(t, { search: "?cwd=remote:ssh:invalid", tab: { kind: "session", sessionId: "tab" } });
  assert.equal(state.initialCwdStatus, "error");
  state.setInitialNavigation((n) => ({ ...n, requestedCwd: null }));
  h.rerender();
  assert.equal(state.initialNavigation.sessionId, null);
});

test("a slow cwd validation yields to a manual session pick", async (t) => {
  const pending = Promise.withResolvers();
  const { h, state, urls } = shell(t, { search: "?cwd=/slow", fetch: () => pending.promise });
  h.result.handleSelectSession(remembered);
  pending.resolve(Response.json({ cwd: "/slow" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.newSessionCwd, null);
  assert.equal(state.selectedSession, remembered);
  assert.deepEqual(urls, ["?session=remembered"]);
});

test("a tab's pending composer restore cannot write over an explicit session URL", async (t) => {
  const pending = Promise.withResolvers();
  const { h, state, urls } = shell(t, { tab: { kind: "new", cwd: "/slow" }, fetch: () => pending.promise });
  h.rerender();
  state.window.location.search = "?session=explicit";
  pending.resolve(Response.json({ cwd: "/slow" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.newSessionCwd, null);
  assert.deepEqual(urls, []);
});

test("an explicit SSH anchor opens a fresh composer without a local validation or memory selection", (t) => {
  const { state, h, urls } = shell(t, { search: `?cwd=${encodeURIComponent(anchor)}&session=other` });
  h.rerender();
  h.result.handleCwdChange(anchor, anchor, remoteKey);
  assert.equal(state.newSessionCwd, anchor);
  assert.equal(state.selectedSession, null);
  assert.deepEqual(urls, []);
});

test("SSH workspace memory cannot switch anchors or substitute a local path or another authority", (t) => {
  const remote = { id: remembered.id, cwd: anchor, projectKey: remoteKey, remoteWorkspace: { workspaceKey: remoteKey } };
  for (const row of [
    { ...remote, cwd: "/repo" },
    { ...remote, cwd: "/fixture/remote-workspaces/ffffffffffffffff" },
    { ...remote, remoteWorkspace: { workspaceKey: "remote:ssh:other.example:22:dev:/repo" } },
    remote,
  ]) {
    const { state, h } = shell(t, { rows: [row] });
    h.result.handleCwdChange(anchor, anchor, remoteKey);
    assert.equal(state.selectedSession, row === remote ? row : null);
  }
});
