import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { isRemoteIoPath } from "../lib/remote-io-path.ts";
import test from "node:test";
import { requestTerminalAttachment } from "../lib/terminal-client.ts";
import { newTerminalTab, nextTerminalNumber, restoreTerminalTabs, terminalTabLabel } from "./terminal-tab-state.ts";

test("SSH terminal creation carries its tab's binding; restore only looks up the existing PTY", async (t) => {
  const cwd = "/fixture/remote-workspaces/0123456789abcdef";
  const tab = newTerminalTab(cwd, 1, "original");
  const restored = restoreTerminalTabs(JSON.stringify({ tabs: [tab] })).tabs[0];
  assert.deepEqual(restored, { ...tab, restored: true });
  for (const sessionId of [null, {}, "", " "]) {
    assert.deepEqual(restoreTerminalTabs(JSON.stringify({ tabs: [{ ...tab, sessionId }] })).tabs, []);
  }
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    requests.push([url, body]);
    return Response.json(body ?? { id: tab.id, cwd, remote: true });
  });
  const fresh = newTerminalTab(cwd);
  const local = newTerminalTab("/repo");
  for (const item of [tab, restored, fresh, local]) {
    await requestTerminalAttachment(item, 80, 24, item.cwd === cwd, item.restored);
  }
  assert.deepEqual(requests, [
    ["/api/terminal", { id: tab.id, cwd, cols: 80, rows: 24, remote: true, sessionId: "original" }],
    [`/api/terminal/${tab.id}`, undefined],
    ["/api/terminal", { id: fresh.id, cwd, cols: 80, rows: 24, remote: true }],
    ["/api/terminal", { id: local.id, cwd: local.cwd, cols: 80, rows: 24 }],
  ]);
});

test("opening, adding and restarting terminals cannot borrow another conversation's binding", () => {
  const source = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const handlers = source.slice(source.indexOf("  const handleOpenTerminal ="), source.indexOf("  // Subagent work opens"))
    + source.slice(source.indexOf("  const handleTerminalClosed ="), source.indexOf("  // A long-lived UI opening"));
  const cwd = "/fixture/remote-workspaces/0123456789abcdef";
  const state = {
    selectedSession: { id: "current", cwd }, terminalTabs: [], isMobile: false, panelStripIds: [],
    useCallback: (fn) => fn, newTerminalTab, nextTerminalNumber, isRemoteIoPath,
    setTerminalTabs(update) { state.terminalTabs = update(state.terminalTabs); },
    setActiveFileTabId(id) { state.active = id; }, setRightPanelOpen() {},
    panelTabAfterClosing: (_ids, _closing, next) => next,
  };
  const [open, add, restart, close] = runInNewContext(`${stripTypeScriptTypes(handlers)}\n[handleOpenTerminal, handleNewTerminal, handleRestartTerminal, handleTerminalClosed]`, state);
  open(cwd, "original");
  const original = state.terminalTabs[0];
  open(cwd, "current");
  assert.equal(state.terminalTabs[1].sessionId, "current");
  open(cwd, "original");
  assert.equal(state.active, original.id);
  assert.equal(state.terminalTabs.length, 2);
  add(original);
  assert.equal(state.terminalTabs[2].sessionId, "original");
  restart(original);
  close(state.terminalTabs[0]);
  assert.notEqual(state.terminalTabs[0].id, original.id);
  assert.equal(state.terminalTabs[0].sessionId, "original");
  add(newTerminalTab(cwd));
  assert.equal(state.terminalTabs.at(-1).sessionId, "current");
  add(newTerminalTab("/fixture/remote-workspaces/ffffffffffffffff"));
  assert.equal(state.terminalTabs.at(-1).sessionId, undefined);

  // Legacy restored PTYs have no pin. A pending restart must leave the old
  // PTY's effect dependencies alone and remember even an unbound click.
  for (const selected of ["A", undefined]) {
    const old = { ...newTerminalTab(cwd), restored: true };
    state.terminalTabs = [old];
    state.selectedSession = selected ? { id: selected, cwd } : null;
    restart(old);
    assert.equal(state.terminalTabs[0].id, old.id);
    assert.equal(state.terminalTabs[0].sessionId, undefined);
    assert.equal(state.terminalTabs[0].restored, true);
    state.selectedSession = { id: "B", cwd };
    close(state.terminalTabs[0]);
    assert.equal(state.terminalTabs.length, 1);
    assert.notEqual(state.terminalTabs[0].id, old.id);
    assert.equal(state.terminalTabs[0].sessionId, selected);
    assert.equal(state.terminalTabs[0].restored, undefined);
  }
});

test("restored workspace tabs retain terminal identity and never request a new shell", () => {
  const first = newTerminalTab("/repo/worktree-a");
  const second = newTerminalTab("/repo/worktree-b");
  assert.notEqual(first.id, second.id);
  const saved = restoreTerminalTabs(JSON.stringify({ tabs: [first, second], activeId: second.id, open: true }));
  assert.deepEqual(saved, {
    tabs: [{ ...first, restored: true }, { ...second, restored: true }],
    activeId: second.id,
    open: true,
  });
});

test("storage corruption cannot create invalid or duplicate terminal tabs", () => {
  assert.deepEqual(restoreTerminalTabs("broken"), { tabs: [], activeId: null, open: false });
  assert.deepEqual(restoreTerminalTabs(null), { tabs: [], activeId: null, open: false });
  const tab = newTerminalTab("/repo");
  const saved = restoreTerminalTabs(JSON.stringify({
    tabs: [null, {}, tab, tab, { ...tab, id: "../../bad" }, { ...tab, cwd: null }],
    activeId: "missing",
  }));
  assert.deepEqual(saved, { tabs: [{ ...tab, restored: true }], activeId: null, open: false });
});

test("a folder's several terminals are each restored with their own shell and number", () => {
  const first = newTerminalTab("/repo");
  const second = newTerminalTab("/repo", 2);
  const other = newTerminalTab("/elsewhere");
  const saved = restoreTerminalTabs(JSON.stringify({ tabs: [first, other, second], activeId: second.id, open: true }));
  assert.deepEqual(saved.tabs, [{ ...first, restored: true }, { ...other, restored: true }, { ...second, restored: true }]);
  assert.equal(saved.activeId, second.id);
});

test("a tab saved without a number, or with a broken one, is its folder's first", () => {
  const tab = newTerminalTab("/repo");
  const other = newTerminalTab("/elsewhere");
  const saved = restoreTerminalTabs(JSON.stringify({ tabs: [{ id: tab.id, cwd: tab.cwd }, { ...other, n: "2" }] }));
  assert.deepEqual(saved.tabs.map((restored) => restored.n), [1, 1]);
});

test("a new terminal takes the lowest number its folder has free", () => {
  const tabs = [newTerminalTab("/repo"), newTerminalTab("/repo", 3), newTerminalTab("/other", 2)];
  assert.equal(nextTerminalNumber(tabs, "/repo"), 2);
  assert.equal(nextTerminalNumber(tabs, "/other"), 1);
  assert.equal(nextTerminalNumber([], "/repo"), 1);
});

test("a terminal's label shows its number from the second on", () => {
  assert.equal(terminalTabLabel(newTerminalTab("/repo"), "repo"), "repo");
  assert.equal(terminalTabLabel(newTerminalTab("/repo", 2), "repo"), "repo (2)");
});
