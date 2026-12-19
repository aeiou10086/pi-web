import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import xterm from "@xterm/xterm";
import ts from "typescript";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import * as terminalClient from "../lib/terminal-client.ts";
import * as xtermPanel from "../lib/terminal-xterm.ts";
import * as extraKeys from "../lib/terminal-extra-keys.ts";
import * as touchPaste from "../lib/terminal-touch-paste.ts";
import * as remotePaths from "../lib/remote-io-path.ts";

const { outputText } = ts.transpileModule(readFileSync(new URL("./TerminalPanel.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

// Keep the installed xterm parser and input paths, including bracketed paste.
// Only replace the DOM, and let each test choose when a pending write parses.
async function mount(t, { restored = true, resize, fit, readText, confirm = assert.fail } = {}) {
  const streams = [], posts = [], writes = [], terminals = [];
  let fontSize = 14, language = "en";
  const tab = { id: "fixture", cwd: "/fixture/remote-workspaces/0123456789abcdef", sessionId: "bound", restored };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    if (body) posts.push(body);
    if (body?.type === "resize" && resize) return resize();
    return Response.json({ id: tab.id, cwd: tab.cwd, remote: true });
  });
  class Terminal extends xterm.Terminal {
    open() {
      terminals.push(this);
      this._core.textarea = new EventTarget();
    }
    write(data, done) {
      writes.push(() => new Promise((resolve) => super.write(data, () => { done?.(); resolve(); })));
    }
  }
  const host = Object.assign(new EventTarget(), { offsetWidth: 800, offsetHeight: 600 });
  const jsx = (_, props) => { if (props.ref) props.ref.current = host; return props; };
  const consumeModifiers = () => extraKeys.NO_TERMINAL_MODIFIERS;
  const imports = {
    react: hooks, "react/jsx-runtime": { jsx, jsxs: jsx },
    "@xterm/xterm": { Terminal },
    "@xterm/addon-fit": { FitAddon: class {
      activate(terminal) { this.terminal = terminal; }
      fit() { fit?.(this.terminal); }
      dispose() {}
    } },
    "@/hooks/useChatAppearance": { useChatAppearance: () => ({ fontSize }), terminalFontSize: n => n - 1 },
    "@/hooks/useI18n": { useI18n: () => {
      const locale = language;
      return { t: (key, args) => args?.code ?? `${locale}:${key}` };
    } },
    "@/hooks/useTerminalTheme": { useTerminalTheme: () => "dark" },
    "@/hooks/useFontPreferences": { subscribeFontPreferences: () => () => {} },
    "@/lib/font-preferences": { readFontWeight: () => 400 },
    "@/lib/remote-io-path": remotePaths,
    "@/lib/stream-budget": { reserveStream: (_, attach) => attach() },
    "@/lib/page-debug": { pageId: () => "page", trackEventSource: (_, stream) => stream },
    "@/lib/terminal-client": terminalClient,
    "@/lib/terminal-xterm": xtermPanel,
    "@/lib/terminal-extra-keys": extraKeys,
    "@/lib/terminal-theme": { TERMINAL_XTERM_THEMES: {} },
    "@/lib/terminal-touch-paste": { ...touchPaste, canReadClipboard: () => !!readText },
    "./TerminalExtraKeys": { useTerminalModifiers: () => ({ consumeModifiers }), useTerminalExtraKeysVisible: () => !!readText },
  };
  const { TerminalPanel } = runInNewContext(`${outputText}\nexports`, {
    exports: {}, require: name => imports[name], URLSearchParams, queueMicrotask, setInterval, clearInterval,
    window: Object.assign(new EventTarget(), { confirm, matchMedia: () => ({ matches: false }) }),
    navigator: { onLine: true, clipboard: { readText } }, getComputedStyle: () => ({ getPropertyValue: () => "" }),
    ResizeObserver: class { observe() {} disconnect() {} },
    EventSource: class {
      static CLOSED = 2;
      readyState = 0;
      constructor(url) { this.url = url; streams.push(this); }
      close() { this.closed = true; }
    },
  });
  const panel = hooks.renderHook(TerminalPanel, { tab, active: true });
  t.after(() => panel.unmount());
  await setImmediate();
  const message = event => streams.at(-1).onmessage({ data: JSON.stringify(event) });
  return {
    terminal: terminals[0], streams, posts, message,
    activate: active => panel.rerender({ tab, active }),
    changeFont(size) { fontSize = size; panel.rerender(); },
    changeLanguage(locale) { language = locale; panel.rerender(); },
    render: () => terminals[0]._core._onRender.fire({ start: 0, end: terminals[0].rows - 1 }),
    open: () => streams.at(-1).onopen(),
    paste(text) {
      const event = new Event("paste", { cancelable: true });
      event.clipboardData = { getData: type => type === "text/plain" ? text : "" };
      // Model xterm's target listener only when the host didn't intercept.
      if (host.dispatchEvent(event)) terminals[0].paste(text);
    },
    pasteButton: () => panel.result.children.at(-1).onPaste(),
    draw: () => writes.shift()(),
    input: () => posts.filter(p => p.type === "input").map(p => p.data).join(""),
    status() {
      panel.flush();
      const [header, notices] = panel.result.children;
      return { dot: header.children[0].children[0].className, error: notices.children[0]?.children, exit: notices.children[1]?.children };
    },
  };
}

test("a parked SSH terminal accepts the first key, paste and committed IME during replay, but not historical answers", async (t) => {
  const p = await mount(t);
  p.open();
  p.message({ type: "output", offset: 8, reset: true, data: "\x1b[?2004h" });
  await p.draw();
  p.activate(false);
  p.terminal.input("hidden");
  p.activate(true);
  assert.equal(p.streams[0].closed, true);
  assert.match(p.streams[1].url, /after=8/);
  p.terminal.input("first");
  p.open();
  p.message({ type: "output", offset: 16, data: "\x1b[>c\x1b[6n" });
  p.paste("a\nb");
  // CompositionHelper commits through the same core event as input(..., true), without onKey.
  p.terminal.input("中文", true);
  p.terminal.input("\x1b[A", true);
  p.terminal._core._onKey.fire({ key: "k" });
  p.terminal.input("k", true);
  p.terminal.input("\x1b[0n", false); // even in the very same task as a key
  await p.draw();
  p.message({ type: "output", offset: 20, data: "\x1b[>c" });
  await p.draw();
  await setImmediate();
  assert.equal(p.input(), "first\x1b[200~a\rb\x1b[201~中文\x1b[Ak\x1b[>0;276;0c");
  assert.ok(!p.posts.some(body => body.cwd), "restore must not create a shell");
});

test("the first key is immediate, but a pre-open paste and subsequent IME wait for restored bracketed mode", async (t) => {
  const p = await mount(t);
  p.terminal.input("k");
  p.paste("one\r\ntwo");
  p.terminal.input("输入");
  p.open();
  const data = "\x1b[>c\x1b[?2004h\x1b[6n";
  p.message({ type: "output", offset: data.length, reset: true, data });
  p.paste("three\nfour");
  p.terminal.input("\r");
  await setImmediate();
  assert.equal(p.input(), "k");
  await p.draw();
  await setImmediate();
  assert.equal(p.input(), "k\x1b[200~one\rtwo\x1b[201~输入\x1b[200~three\rfour\x1b[201~\r");
});

test("a truncated reset can lose bracketed paste: declining discards queued Enter without disabling later input", async (t) => {
  const prompts = [];
  const p = await mount(t, { confirm: message => { prompts.push(message); return false; } });
  const output = "\x1b[?2004h" + "x".repeat(128 * 1024);
  p.open();
  p.message({ type: "output", reset: true, offset: output.length, data: output.slice(-128 * 1024) });
  p.paste("first\nsecond");
  p.terminal.input("\r");
  p.changeLanguage("zh-CN");
  assert.equal(p.streams.length, 1);
  await p.draw();
  assert.equal(p.terminal.modes.bracketedPasteMode, false);
  p.paste("single");
  p.paste("trailing\r"); // also protect a native paste *after* the replay
  p.terminal.input("新");
  await setImmediate();
  assert.deepEqual(prompts, ["zh-CN:terminal.confirmMultilinePaste", "zh-CN:terminal.confirmMultilinePaste"]);
  assert.equal(p.input(), "single新");
});

test("the warning follows the same terminal across suffix reconnects, not a confirmed mode or complete reset", async (t) => {
  const confirm = t.mock.fn(() => true);
  const p = await mount(t, { confirm, readText: async () => "a\r\nb" });
  p.open();
  p.message({ type: "output", reset: true, offset: 100, data: "tail" });
  await p.draw();
  p.activate(false);
  p.activate(true);
  p.pasteButton();
  p.open();
  p.message({ type: "output", offset: 100, data: "" });
  await setImmediate();
  assert.equal(p.input(), "a\rb");
  assert.equal(confirm.mock.callCount(), 1);
  p.message({ type: "output", offset: 108, data: "\x1b[?2004h" });
  await p.draw();
  p.paste("c\nd");
  p.message({ type: "output", reset: true, offset: 116, data: "\x1b[?2004h" });
  p.paste("e\nf");
  await p.draw();
  const complete = "😃".repeat(60);
  p.message({ type: "output", reset: true, offset: complete.length, data: complete });
  p.paste("g\nh");
  await p.draw();
  await setImmediate();
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(p.input(), "a\rb\x1b[200~c\rd\x1b[201~\x1b[200~e\rf\x1b[201~g\rh");
});

test("a paste confirmation cannot carry across detachment, even on the same terminal", async (t) => {
  const p = await mount(t, { confirm: () => { p.activate(false); p.activate(true); return true; } });
  p.open();
  p.message({ type: "output", offset: 100, reset: true, data: "tail" });
  p.paste("one\ntwo");
  p.terminal.input("\r");
  await p.draw();
  assert.equal(p.streams.length, 2);
  p.open();
  p.message({ type: "output", offset: 100, data: "" });
  await setImmediate();
  assert.equal(p.input(), "");
});

test("a button paste resolved during reset must still wait for bracketed mode", async (t) => {
  const p = await mount(t, { readText: async () => "first\nsecond" });
  p.open();
  p.message({ type: "output", offset: 12, reset: true, data: "\x1b[?2004h\x1b[>c" });
  p.pasteButton();
  p.terminal.input("中文");
  await setImmediate();
  assert.equal(p.input(), "");
  await p.draw();
  await setImmediate();
  assert.equal(p.input(), "\x1b[200~first\rsecond\x1b[201~中文");
});

test("the paste button reserves its position and reset restores the current mode before encoding", async (t) => {
  const read = Promise.withResolvers();
  const p = await mount(t, { readText: () => read.promise });
  p.open();
  p.message({ type: "output", offset: 8, reset: true, data: "\x1b[?2004h" });
  await p.draw();
  p.activate(false);
  p.activate(true);
  p.pasteButton();
  p.terminal.input("x");
  p.paste("a\nb");
  p.open();
  p.message({ type: "output", offset: 12, reset: true, data: "\x1b[?2004l\x1b[>c" });
  await p.draw();
  await setImmediate();
  assert.equal(p.input(), "");
  read.resolve("first\nsecond");
  await setImmediate();
  assert.equal(p.input(), "first\rsecondxa\rb");
});

test("an empty reconnect suffix releases paste exactly once, even if clipboard permission was denied", async (t) => {
  const p = await mount(t, { readText: async () => { throw new Error("dismissed"); } });
  p.open();
  p.message({ type: "output", offset: 8, reset: true, data: "\x1b[?2004h" });
  await p.draw();
  p.activate(false);
  p.activate(true);
  p.pasteButton();
  p.paste("yes");
  p.terminal.input("!");
  p.open();
  p.message({ type: "output", offset: 8, data: "" });
  await setImmediate();
  assert.equal(p.input(), "\x1b[200~yes\x1b[201~!");
});

for (const reason of ["exit", "park", "error", "reconnect", "writer failure"]) {
  test(`unparsed paste, pending clipboard and following keys are discarded on ${reason}`, async (t) => {
    const read = Promise.withResolvers();
    const p = await mount(t, { readText: () => read.promise,
      resize: reason === "writer failure" ? () => Response.json({ error: "gone" }, { status: 404 }) : undefined });
    p.open();
    p.message({ type: "output", offset: 12, reset: true, data: "\x1b[?2004h\x1b[>c" });
    p.paste("discard\nme");
    p.pasteButton();
    p.terminal.input("旧");
    if (reason === "exit") p.message({ type: "exit", exitCode: 0 });
    if (reason === "park") { p.activate(false); p.activate(true); }
    if (reason === "error") p.streams[0].onerror();
    await setImmediate();
    const resumed = !["exit", "writer failure"].includes(reason);
    if (resumed) {
      p.open();
      p.message({ type: "output", offset: 20, data: "\x1b[?2004h" });
      p.paste("new");
    }
    read.resolve("stale");
    await p.draw();
    await setImmediate();
    assert.equal(p.input(), "", "old callback must not flush a new attachment");
    if (resumed) {
      await p.draw();
      await setImmediate();
      assert.equal(p.input(), "\x1b[200~new\x1b[201~");
    }
  });
}

test("invalid snapshot data drops unencoded input and closes the stream", async (t) => {
  const p = await mount(t);
  p.open();
  p.paste("not\nsent");
  p.terminal.input("x");
  p.streams[0].onmessage({ data: "not JSON" });
  await setImmediate();
  assert.equal(p.input(), "");
  assert.equal(p.streams[0].closed, true);
  assert.equal(p.status().dot, "terminal-status-dot is-error");
});

test("a newly created SSH shell still receives its startup answer once", async (t) => {
  const read = Promise.withResolvers();
  const p = await mount(t, { restored: false, readText: () => read.promise });
  assert.equal(p.posts[0].sessionId, "bound");
  assert.equal(p.posts[0].remote, true);
  p.open();
  p.pasteButton();
  p.message({ type: "output", offset: 4, reset: true, data: "\x1b[>c" });
  await p.draw();
  await setImmediate();
  assert.equal(p.input(), "\x1b[>0;276;0c", "startup reply need not wait for clipboard access");
  p.open();
  read.resolve("discarded");
  p.message({ type: "output", offset: 8, data: "\x1b[>c" });
  await p.draw();
  await setImmediate();
  assert.equal(p.input(), "\x1b[>0;276;0c");
});

for (const scroll of ["at bottom", "scrolled up before hiding", "scrolled up before first paint"]) {
  test(`refit after a hidden font change: ${scroll}`, async (t) => {
    const p = await mount(t, { fit(terminal) {
      if (terminal.options.fontSize === 13) terminal.resize(73, 44);
      else terminal.resize(55, 31);
    } });
    p.open();
    const prompt = "long-prompt-fixture:workspace-a tester$ ";
    const data = Array.from({ length: 90 }, (_, i) => `${i + 1}: ${prompt}${"x".repeat(80)}\r\n`).join("") + prompt;
    p.message({ type: "output", offset: data.length, reset: true, data });
    await p.draw();
    const buffer = p.terminal.buffer.active;
    assert.equal(buffer.viewportY, buffer.baseY);
    if (scroll === "scrolled up before hiding") p.terminal.scrollLines(-3);
    p.activate(false);
    p.changeFont(18); // desktop: panel is clipped but host still has its full dimensions
    assert.equal(p.terminal.rows, 44, "do not resize against the paused renderer");
    p.activate(true);
    p.open();
    assert.match(p.status().dot, /is-connecting/, "socket open is not ready until the new dimensions are queued");
    if (scroll === "scrolled up before first paint") p.terminal.scrollLines(-3);
    const first = () => buffer.getLine(buffer.viewportY).translateToString(true).slice(0, 45);
    const reading = first();
    p.render();
    assert.match(p.status().dot, /is-ready/);
    assert.equal(p.terminal.rows, 31);
    if (scroll !== "at bottom") {
      assert.match(reading, /^68: /);
      assert.equal(first(), reading);
    }
    assert.equal(p.terminal._core.markers.length, 0);
    const reply = "\r\nCOLS_AFTER:31 55\r\n" + prompt;
    p.message({ type: "output", offset: data.length + reply.length, data: reply });
    await p.draw();
    await setImmediate();
    const visible = Array.from({ length: 31 }, (_, i) => buffer.getLine(buffer.viewportY + i).translateToString(true));
    assert.equal(visible.includes("COLS_AFTER:31 55"), scroll === "at bottom");
    assert.equal(buffer.viewportY === buffer.baseY, scroll === "at bottom");
    if (scroll !== "at bottom") assert.equal(first(), reading);
    assert.deepEqual(p.posts.filter(post => post.type === "resize").map(post => [post.cols, post.rows]), [[73, 44], [55, 31]]);
  });
}

test("real xterm keeps the same short line three rows up through a visible font change", async (t) => {
  const p = await mount(t, { fit(terminal) {
    if (terminal.options.fontSize === 13) terminal.resize(73, 44);
    else terminal.resize(55, 31);
  } });
  p.open();
  const data = Array.from({ length: 90 }, (_, i) => `line ${i + 1}\r\n`).join("");
  p.message({ type: "output", offset: data.length, reset: true, data });
  await p.draw();
  p.terminal.scrollLines(-3);
  const buffer = p.terminal.buffer.active;
  const first = () => buffer.getLine(buffer.viewportY).translateToString(true);
  assert.equal(first(), "line 45");
  p.changeFont(18);
  assert.equal(first(), "line 45");
  p.changeFont(14);
  assert.equal(first(), "line 45");
});

for (const late of [true, false]) {
  test(`a resize 404 ${late ? "after" : "before"} exit cannot replace the final status`, async (t) => {
    const { promise, resolve } = Promise.withResolvers();
    const p = await mount(t, { resize: () => promise });
    p.open();
    await setImmediate();
    assert.equal(p.posts.at(-1).type, "resize");
    const exit = () => p.message({ type: "exit", exitCode: 7 });
    if (late) exit();
    resolve(Response.json({ error: "Terminal not found" }, { status: 404 }));
    await setImmediate();
    if (!late) {
      assert.equal(p.status().error, "Terminal not found", "failures while still live must be visible");
      exit();
    }
    assert.deepEqual(p.status(), { dot: "terminal-status-dot is-exited", error: undefined, exit: 7 });
    assert.equal(p.streams[0].closed, true);
    assert.equal(p.terminal.options.disableStdin, true);
  });
}
