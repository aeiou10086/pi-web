// Standalone, after an isolated 0.22.2 production build: node e2e/session-refresh.mjs
// No dev server, user profile, model credentials, or existing sessions required.
import assert from "node:assert/strict";
import { serverStopper } from "./test-server.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { checkAgentSearch, checkFirstHandshake, checkInitialOutage, checkMobileControls, selectOtherInSecondTab } from "./session-refresh-controls.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const timeout = 20_000;
const count = 1762;
const messages = { selected: "A selected chat message", other: "Other quartzmarker message" };
const summary = "?summary=1&sidebar=1";
const hydrate = "?hydrate=1&sidebar=1";
const catalogue = "/api/sessions";

function seed(home, agent) {
  const cwd = join(home, "workspace");
  const dir = join(agent, "sessions", "test");
  mkdirSync(cwd);
  mkdirSync(dir, { recursive: true });
  const timestamp = "2026-01-01T00:00:00.000Z";
  const path = (id) => join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  function write(id, text, parent, description) {
    const rows = [{ type: "session", version: 3, id, timestamp, cwd, parentSession: parent && path(parent) }];
    if (parent) rows.push({
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
      data: { version: 1, parentSessionId: parent, parentSessionPath: path(parent), profile: "demo", description },
    });
    rows.push({
      type: "message", id: "input", parentId: parent ? "meta" : null, timestamp,
      message: { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(timestamp) },
    });
    writeFileSync(path(id), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  for (const [id, text] of Object.entries(messages)) write(id, text);
  for (let i = 0; i < count - 2; i++) {
    write(`child-${i}`, `needle-${i}-end ${"context ".repeat(181)}`, i < 9 ? "selected" : "other", `Child ${i}`);
  }
}

async function start(home, env) {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env, stdio: ["ignore", "ignore", "inherit"],
  });
  await once(server, "spawn");
  const stopChild = serverStopper(server, root);
  try {
    const deadline = Date.now() + timeout;
    while (true) {
      assert.equal(server.exitCode ?? server.signalCode, null, "next start exited early");
      const res = await fetch(base, { redirect: "error", signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (res?.ok) break;
      assert.ok(Date.now() < deadline, "isolated next start not ready");
      await delay(150);
    }
    await run(base, home);
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, "exit");
      stopChild("SIGTERM");
      const timer = setTimeout(() => stopChild("SIGKILL"), 5000);
      try { await stopped; } finally { clearTimeout(timer); }
    }
  }
}

async function checkProjection(base) {
  const get = async (query) => {
    const res = await fetch(base + catalogue + query, { redirect: "error", signal: AbortSignal.timeout(timeout) });
    assert.equal(res.status, 200);
    const { sessions } = await res.json();
    assert.equal(sessions.length, count);
    assert.equal(new Set(sessions.map((row) => row.id)).size, count);
    return sessions;
  };
  const full = await get("");
  const compact = await get(summary);
  const children = compact.filter((row) => row.relation?.kind === "subagent");
  assert.equal(children.length, count - 2);
  assert.ok(children.every((row) => row.firstMessage === ""));
  assert.match((await get("")).find((row) => row.id === "child-1").firstMessage, /^needle-1-end/);
  const bytes = (rows) => Buffer.byteLength(JSON.stringify(rows));
  // 0.22.2 caps ordinary catalogue prompts at 500 characters. Do not tie a
  // compression ratio to the length of the temporary HOME in every row.
  const saved = bytes(full) - bytes(compact);
  assert.ok(saved >= 400 * children.length, `only ${saved} bytes saved`);
  console.log({ sessions: count, saved });
}

async function until(test, label) {
  const end = Date.now() + timeout;
  while (!test()) {
    assert.ok(Date.now() < end, `timed out: ${label}`);
    await delay(25);
  }
}

// Gate delivery, not rendering time: a fast machine cannot pass by winning a
// sleep race, and a slow one has the entire assertion timeout to draw the chat.
async function restore(page, base, mode) {
  const fallback = mode === "fallback";
  const slowDetail = mode === "fast-list" || mode === "empty-list";
  const id = fallback ? "other" : "selected";
  const detail = `${catalogue}/${id}`;
  const transcript = page.locator('[data-entry-id="input"]:not([data-message-role])').filter({ hasText: messages[id] });
  const selectedRow = page.locator(`[data-row-key$=":${id}"] a[aria-current="true"]`);
  const lists = [], details = [], responses = [];
  const relevant = (url) => url.pathname === catalogue || url.pathname === detail;
  const record = (res) => {
    if (relevant(new URL(res.url())) && res.request().method() === "GET") responses.push(res);
  };
  const response = (path) => responses.find((res) => new URL(res.url()).pathname === path);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const intercept = async (route) => {
    const req = route.request();
    if (req.method() !== "GET") return route.continue();
    const url = new URL(req.url());
    if (url.pathname === catalogue) {
      lists.push(url.search);
      if (!slowDetail) await gate;
      if (mode === "empty-list" && url.search === summary) {
        return route.fulfill({ json: { sessions: [], sessionListVersion: 0 } });
      }
    } else {
      details.push(url.search);
      if (fallback && details.length === 1) return route.fulfill({ status: 503, json: { error: "synthetic" } });
      if (slowDetail) await gate;
    }
    return route.continue();
  };
  page.on("response", record);
  await page.route(relevant, intercept);
  try {
    const start = performance.now();
    const opts = { waitUntil: "domcontentloaded" };
    if (mode === "url" || fallback) await page.goto(`${base}/?session=${id}`, opts);
    else if (mode === "tab") await page.goto(`${base}/`, opts);
    else await page.reload(opts);

    await until(() => lists.length, `${mode}: initial summary`);
    assert.equal(lists[0], summary);
    assert.equal(details.length, 1, `${mode}: detail must start before the list`);
    assert.equal(new URLSearchParams(details[0]).get("force"), "1");
    if (slowDetail) {
      await until(() => response(catalogue), `${mode}: summary before detail`);
      assert.equal(await response(catalogue).finished(), null);
      // A collapsed group can expose no conversation rows until selection.
      // Assert delivery and let React commit the list, not the selection
      // which is intentionally gated on this very detail response.
      const earlyList = await response(catalogue).json();
      assert.equal(earlyList.sessions.length, mode === "empty-list" ? 0 : count);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(details.length, 1);
      assert.equal(response(detail), undefined);
    } else if (fallback) {
      await until(() => response(detail), "injected failure");
      assert.equal(response(detail).status(), 503);
      assert.equal(await transcript.count(), 0);
    } else {
      await transcript.waitFor();
      console.log({ mode, chatVisibleMs: Math.round(performance.now() - start), catalogueHeld: true });
      assert.equal(response(catalogue), undefined, `${mode}: chat waited for catalogue`);
    }
    release();
    await transcript.waitFor();
    await until(() => response(catalogue), `${mode}: summary response`);
    const result = await response(catalogue).json();
    assert.equal(result.sessions.length, mode === "empty-list" ? 0 : count);
    const pending = result.sessions.some((row) => row.detailsPending);
    if (pending) {
      await until(() => responses.some((res) => res.url() === base + catalogue + hydrate), "pending rows need hydration");
      const hydrated = await responses.find((res) => res.url() === base + catalogue + hydrate).json();
      assert.equal(hydrated.sessions.length, count);
      assert.ok(!hydrated.sessions.some((row) => row.detailsPending));
    }
    if (mode !== "empty-list") await selectedRow.first().waitFor();
    // Observe past the 750 ms hydration timer even for an already complete list.
    await delay(1000);
    assert.deepEqual(lists, pending ? [summary, hydrate] : [summary], `${mode}: unexpected list refresh`);
    assert.equal(details.length, fallback ? 2 : 1, `${mode}: duplicate detail`);
    assert.deepEqual(responses.filter((res) => new URL(res.url()).pathname === detail).map((res) => res.status()), fallback ? [503, 200] : [200]);
    assert.equal(await transcript.count(), 1);
    assert.ok(await transcript.isVisible());
    assert.equal(new URL(page.url()).searchParams.get("session"), id);
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem("pi-web:tab-open-session"))?.sessionId), id);
    // Browser startTime excludes the time spent waiting behind the route gate.
    const gap = await page.evaluate(([list, chat]) => {
      const entries = performance.getEntriesByType("resource");
      const start = (path) => entries.find((e) => new URL(e.name).pathname === path)?.startTime;
      return start(list) - start(chat);
    }, [catalogue, detail]);
    assert.ok(gap >= 100, `${mode}: expected a head start (~200 ms), got ${gap} ms`);
    console.log({ mode, id, gapMs: Math.round(gap), details: details.length, lists });
  } finally {
    release();
    await page.unroute(relevant, intercept);
    page.off("response", record);
  }
}

async function run(base, home) {
  const browser = await chromium.launch({
    headless: true,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
    args: ["--disable-background-networking", "--no-first-run"],
  });
  try {
    const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", viewport: { width: 1360, height: 900 } });
    context.setDefaultTimeout(timeout);
    const errors = [];
    context.on("weberror", (event) => errors.push(event.error().message));
    await context.route("**/*", (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    const page = await context.newPage();
    // No catalogue warm-up before the first real navigation.
    await restore(page, base, "url");
    await checkProjection(base);
    await restore(page, base, "reload");
    await checkAgentSearch(page);
    const second = await selectOtherInSecondTab(context, base);
    await page.bringToFront();
    await restore(page, base, "tab");
    assert.equal(new URL(second.url()).searchParams.get("session"), "other");
    await second.close();
    await restore(page, base, "fast-list");
    await restore(page, base, "empty-list");
    await restore(page, base, "fallback");
    await checkMobileControls(page);
    await page.close();
    await checkFirstHandshake(context, base);
    await checkInitialOutage(context, base);
    assert.deepEqual(errors, []);
    console.log("PASS: session refresh, two tabs, search and mobile toolbar");
  } finally {
    await browser.close();
  }
}

assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "0.22.2");
assert.ok(existsSync(join(root, ".next/BUILD_ID")), "requires an isolated production build");
for (const name of [".env", ".env.local", ".env.production", ".env.production.local", ".piweb-password"]) {
  assert.ok(!existsSync(join(root, name)), `refusing non-isolated checkout: ${name}`);
}
const home = mkdtempSync(join(tmpdir(), "pi-refresh-"));
try {
  const agent = join(home, "agent");
  seed(home, agent);
  await start(home, {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1", NEXT_TELEMETRY_DISABLED: "1", NODE_ENV: "production",
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}
