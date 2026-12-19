import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook, useEffect, useRef } from "./__fixtures__/react-hook-shim.mjs";

const jiti = createJiti(import.meta.url, {
  tsconfigPaths: true, alias: { react: fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url)) },
});
const { useSessionCatalog, RUNNING_SESSIONS_POLL_MS: poll } = await jiti.import("./useSessionCatalog.ts");
const { useInitialSession } = await jiti.import("./useInitialSession.ts");
const { takeInitialSession } = await jiti.import("@/lib/initial-session");
const { checkUnlistedRunningSessions } = await jiti.import("@/components/session-catalog-helpers");
// Run the sidebar's actual effect so the test covers its refresh, unlisted
// session check and notification together, even across separate renders.
const source = await readFile(new URL("../components/SessionSidebar.tsx", import.meta.url), "utf8");
const start = source.lastIndexOf("  useEffect(() => {", source.indexOf("const completedInBackground ="));
const end = source.indexOf("  // Opening a session reads it here", start);
assert.ok(start >= 0 && end > start);
const useCompletion = new Function("useEffect", "useRef", "checkUnlistedRunningSessions", "RUNNING_SESSIONS_POLL_MS", `
  return function useCompletion(catalog, onBackgroundTaskDone) {
    const { allSessions, loading, runningSessionIds, subagentsActiveSessionIds, loadSessions, coveredCompletionIds,
      runningObservedAtRef, serverClockRef, currentSuppressedCompletionSessionIdsRef } = catalog;
    const selectedSessionId = "target", isHiddenRelation = () => false, setUnreadMarks = () => {}, sendRead = () => {};
    const previousRunningSessionIdsRef = useRef(new Set()), previousActiveSessionIdsRef = useRef(new Set());
    const previousSuppressedCompletionSessionIdsRef = useRef(new Set()), checkedUnlistedAfterLoadRef = useRef(false);
    ${stripTypeScriptTypes(source.slice(start, end))}
  }
`)(useEffect, useRef, checkUnlistedRunningSessions, poll);
const target = { id: "target", cwd: "/project" };
const other = { id: "other", cwd: "/other" };
const unavailable = () => new Response(null, { status: 503 });
const detail = () => Response.json({
  sessionId: target.id, info: { ...target, name: "direct" }, tree: [], treeFormat: "summary", context: { messages: [] },
});

function mount(t, overrides = {}) {
  const server = { version: 1, running: [], rows: [target, other], detail, ...overrides };
  const requests = [], loaded = [], selections = [], notifications = [];
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    const snapshot = { sessionListVersion: server.version, runningSessionIds: server.running };
    if (url === "/api/agent/running") return Response.json(snapshot);
    if (url.startsWith("/api/sessions/target?")) return server.detail();
    assert.ok(url.startsWith("/api/sessions?"));
    return server.list?.() ?? Response.json({ ...snapshot, sessions: server.rows });
  });
  const noteUiRevision = () => {};
  const h = renderHook(({ disabled = false, refreshKey = 0 }) => {
    const catalog = useSessionCatalog({
      refreshKey, initialSessionId: target.id, noteUiRevision, onSessionsLoaded: () => loaded.push(server.version),
    });
    const { allSessions, loading } = catalog;
    useCompletion(catalog, (ids) => notifications.push(ids));
    const initial = useInitialSession({
      id: target.id, disabled, sessions: allSessions, loading,
      onRestore: (row) => selections.push(row), onFallback: (missing) => selections.push({ missing }),
    });
    return { ...catalog, ...initial };
  }, {});
  t.after(() => { h.unmount(); delete globalThis.document; delete globalThis.window; });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      h.flush();
    }
  };
  return { h, server, requests, loaded, selections, notifications, tick };
}

test("a version reload already covers that commit's background completion, not later refreshes", async (t) => {
  const { h, server, requests, loaded, tick } = mount(t, { running: [other.id] });
  await tick(200);
  server.version++;
  server.running = [];
  await tick(poll);
  assert.deepEqual(loaded, [1, 2]);
  assert.equal(requests.filter((url) => url === "/api/sessions?sidebar=1").length, 1);
  await h.result.loadSessions();
  await tick(0);
  server.running = [other.id];
  await tick(poll);
  server.running = []; // no version change: the sidebar's refresh is still needed
  await tick(poll);
  assert.deepEqual(loaded, [1, 2, 2, 2]);
});

test("a tab returning during a version read shares that read and uses the newest running set", async (t) => {
  const { h, server, requests, tick } = mount(t, { running: [other.id] });
  await tick(200);
  const pending = Promise.withResolvers();
  server.version++;
  server.list = () => pending.promise;
  await tick(poll);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  server.running = [];
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(0);
  assert.equal(requests.filter((url) => url === "/api/sessions?sidebar=1").length, 1);
  pending.resolve(Response.json({ sessionListVersion: 2, sessions: [target, other] }));
  await tick(0);
  assert.equal(h.result.runningSessionIds.size, 0);
  assert.equal(requests.filter((url) => url === "/api/sessions?sidebar=1").length, 1);
});

test("a list that lands while hidden covers its delayed completion, not the next run", async (t) => {
  const { h, server, requests, notifications, tick } = mount(t, { running: [other.id] });
  await tick(200);
  const pending = Promise.withResolvers();
  server.running = [];
  server.version++;
  server.list = () => pending.promise;
  await tick(poll);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  pending.resolve(Response.json({ sessionListVersion: 2, sessions: [target, other], runningSessionIds: [] }));
  await tick(0);
  assert.ok(h.result.runningSessionIds.has(other.id));
  server.list = null;
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(0);
  const reads = () => requests.filter((url) => url === "/api/sessions?sidebar=1").length;
  assert.deepEqual(notifications, [[other.id]]);
  assert.equal(reads(), 1);
  server.running = [other.id];
  await tick(poll);
  server.running = [];
  await tick(poll);
  assert.deepEqual(notifications, [[other.id], [other.id]]);
  assert.equal(reads(), 2);
});

test("a version refresh during pending hydration still hydrates exactly once", async (t) => {
  const { server, h, requests, tick } = mount(t, { rows: [{ ...target, detailsPending: true }] });
  await tick(200);
  assert.equal(h.result.sessionDetailsLoaded, false);
  server.version++;
  server.rows = [target];
  document.dispatchEvent(new Event("visibilitychange"));
  await tick(0);
  await tick(750);
  assert.equal(h.result.sessionDetailsLoaded, true);
  assert.deepEqual(requests.filter((url) => url.startsWith("/api/sessions?")), [
    "/api/sessions?summary=1&sidebar=1", "/api/sessions?hydrate=1&sidebar=1",
  ]);
});

test("two 503s do not consume the URL/tab target; the first successful poll restores it once", async (t) => {
  const { server, selections, tick, h } = mount(t, { detail: unavailable, list: unavailable });
  await tick(200);
  await tick(poll);
  assert.ok(h.result.error);
  assert.deepEqual(selections, []);
  server.list = null;
  await tick(poll);
  assert.deepEqual(selections, [target]);
  assert.equal(h.result.error, null);
  server.version++;
  await tick(poll);
  assert.deepEqual(selections, [target]);
});

test("manual selection while both reads are down cancels recovery", async (t) => {
  const { server, selections, tick, h } = mount(t, { detail: unavailable, list: unavailable });
  await tick(200);
  h.rerender({ disabled: true });
  server.list = null;
  await tick(poll);
  h.rerender({ disabled: false });
  await tick(0);
  assert.deepEqual(selections, []);
});

test("a definitive 404 cannot be resurrected by a stale catalogue row", async (t) => {
  const { selections, tick } = mount(t, { detail: () => new Response(null, { status: 404 }) });
  await tick(200);
  assert.deepEqual(selections, [{ missing: true }]);
});

test("a catalogue fallback never treats an SSH session's remote POSIX path as a local cwd", async (t) => {
  const projectKey = "remote:ssh:build.example:22:dev:/project";
  const row = { ...target, projectKey, remoteWorkspace: { workspaceKey: projectKey } };
  const { selections, tick } = mount(t, { detail: unavailable, rows: [row] });
  await tick(200);
  assert.deepEqual(selections, [{ missing: true }]);
});

test("a recovered empty list is distinct from a failed list", async (t) => {
  const { server, selections, tick } = mount(t, { detail: unavailable, list: unavailable, rows: [] });
  await tick(200);
  assert.deepEqual(selections, []);
  server.list = null;
  await tick(poll);
  assert.deepEqual(selections, [{ missing: true }]);
});

test("the list may arrive first but the direct read owns the selection and one-shot handoff", async (t) => {
  const pending = Promise.withResolvers();
  const { h, selections, tick } = mount(t, { detail: () => pending.promise });
  await tick(200);
  assert.equal(h.result.allSessions.length, 2);
  assert.deepEqual(selections, []);
  pending.resolve(detail());
  await tick(0);
  assert.equal(selections[0].name, "direct");
  assert.equal(takeInitialSession(selections[0]).sessionId, target.id);
  assert.equal(takeInitialSession(selections[0]), undefined);
});

test("a successful direct read does not wait for a failed list", async (t) => {
  const { selections, tick } = mount(t, { list: unavailable });
  await tick(0);
  assert.equal(selections[0].name, "direct");
  await tick(200);
  assert.equal(selections.length, 1);
});
