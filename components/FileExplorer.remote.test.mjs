import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInThisContext } from "node:vm";
import { createJiti } from "jiti";
import React from "react";
import ts from "typescript";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import { openFileTab } from "./file-tab-state.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, jsx: { runtime: "automatic" } });
const { getFileApiUrl } = await jiti.import("../hooks/useFileWatch.ts");
const { outputText } = ts.transpileModule(readFileSync(new URL("./FileExplorer.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const explorer = {};
runInThisContext(`(function(exports, require) {${outputText}\n})`)(explorer, (name) => {
  if (name === "react") return { ...React, ...hooks, useImperativeHandle() {}, useContext: () => null };
  if (name === "@/hooks/useI18n") return { useI18n: () => ({ t: (key) => key }) };
  return jiti(name);
});
const { FileExplorer, TreeNode } = explorer;
const cwd = "/fixture/remote-workspaces/0123456789abcdef";

function nodes(element) {
  if (Array.isArray(element)) return element.flatMap(nodes);
  return element?.props ? [element, ...nodes(element.props.children)] : [];
}
const row = (hook) => nodes(hook.result).find((node) => node.type === TreeNode)?.props;

test("an SSH tree binds root, refresh, nested listing, leaf and subsequent viewer requests to one session", async (t) => {
  globalThis.window = new EventTarget();
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname, searchParams } = new URL(url, "http://fixture.invalid");
    urls.push([pathname, Object.fromEntries(searchParams)]);
    return Response.json({ entries: [pathname.endsWith("/src") ? { name: "a.ts", isDir: false } : { name: "src", isDir: true }] });
  });
  const sessionId = "one & two";
  const opened = [];
  const props = { cwd, sessionId, changesCollapsed: true, onOpenFile: (...args) => opened.push(args) };
  const root = hooks.renderHook(FileExplorer.render, props);
  t.after(() => { root.unmount(); delete globalThis.window; });
  await setImmediate(); root.flush();
  root.rerender({ ...props, refreshKey: 1, showHidden: true });
  await setImmediate(); root.flush();
  const folder = hooks.renderHook(TreeNode, { ...row(root), expandedPaths: new Set([`${cwd}/src`]) });
  t.after(() => folder.unmount());
  await setImmediate(); folder.flush();
  const leaf = hooks.renderHook(TreeNode, row(folder));
  t.after(() => leaf.unmount());
  nodes(leaf.result).find((node) => node.props.className === "file-tree-row").props.onClick();
  const path = `${cwd}/src/a.ts`;
  assert.deepEqual(opened, [[path, "a.ts", { sourceSessionId: sessionId }]]);
  const query = { type: "list", sessionId, remote: "1" };
  const url = `/api/files${cwd}`;
  assert.deepEqual(urls, [[url, query], [url, { ...query, hidden: "1" }], [`${url}/src`, { ...query, hidden: "1" }]]);
  const input = { filePath: path, fileName: "a.ts", tabId: `file:${path}`, ...opened[0][2] };
  const tabs = openFileTab([], input);
  for (const type of ["meta", "read"]) {
    const params = new URL(getFileApiUrl(path, type, tabs[0].sourceSessionId, { offset: 8 }), "http://fixture.invalid").searchParams;
    assert.deepEqual(Object.fromEntries(params), { ...query, type, offset: "8" });
  }
  const [fresh] = openFileTab(tabs, { ...input, sourceSessionId: null });
  assert.equal(fresh.sourceSessionId, null);
  assert.equal(fresh.viewerRevision, 1);

  root.rerender({ ...props, sessionId: "other" });
  assert.equal(row(root), undefined, "same-anchor switch immediately unmounts old nodes");
  await setImmediate(); root.flush();
  assert.equal(row(root).sessionId, "other");
  assert.deepEqual(urls.at(-1), [url, { ...query, sessionId: "other" }]);
  root.rerender({ ...props, sessionId: undefined });
  assert.deepEqual(urls.at(-1), [url, { type: "list", remote: "1" }]);
  assert.equal(getFileApiUrl("/repo/src", "list"), "/api/files/repo/src?type=list");
});
