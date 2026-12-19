// Invoked by session-refresh.mjs against the synthetic selected/other family.
import assert from "node:assert/strict";

export async function checkAgentSearch(page) {
  const requests = [];
  const track = (request) => {
    if (new URL(request.url()).pathname === "/api/sessions/search/agents") requests.push(request);
  };
  page.on("request", track);
  try {
    const toggle = page.getByRole("button", { name: "Agents", exact: true });
    const panel = page.getByRole("listbox", { name: "Agents" });
    const search = panel.getByRole("searchbox", { name: "Search agents" });
    const child = (i) => panel.getByText(`Child ${i}`, { exact: true });
    await toggle.click();
    await child(1).waitFor();
    await child(2).waitFor();
    assert.equal(requests.length, 0, "opening the panel must not fetch prompts");
    // Neither the displayed description nor the compact row contains this token.
    await search.fill("NEEDLE-1-END");
    await child(2).waitFor({ state: "hidden" });
    await child(1).waitFor();
    await search.fill("needle-2-end");
    await child(2).waitFor();
    await child(1).waitFor({ state: "hidden" });
    await search.fill("needle-99-end");
    await panel.getByText("No matching agents", { exact: true }).waitFor();
    await search.clear();
    await child(1).waitFor();
    assert.equal(requests.length, 1, "reuse prompts within one open panel");
    assert.equal(requests[0].method(), "POST");
    assert.deepEqual(requests[0].postDataJSON().ids.sort(), Array.from({ length: 9 }, (_, i) => `child-${i}`));
    await toggle.click();
    await panel.waitFor({ state: "hidden" });
  } finally {
    page.off("request", track);
  }
}

// Leave the shared workspace pointing elsewhere, without touching the original tab.
export async function selectOtherInSecondTab(context, base) {
  const tab = await context.newPage();
  await tab.goto(`${base}/?session=selected`, { waitUntil: "domcontentloaded" });
  await tab.locator('[data-row-key$=":selected"] a[aria-current="true"]').waitFor();
  await tab.locator('button[aria-controls="session-search-input"]').click();
  await tab.locator("#session-search-input").fill("quartzmarker");
  await tab.locator("#session-sidebar-panel-sessions button mark").filter({ hasText: /^quartzmarker$/ }).first().click();
  await tab.locator('[data-entry-id="input"]').filter({ hasText: "Other quartzmarker message" }).first().waitFor();
  await tab.waitForURL(`${base}/?session=other`);
  await tab.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem("pi-web:last-open-by-workspace") || "{}")).includes("other"));
  return tab;
}

export async function checkMobileControls(page) {
  const resize = (width) => page.setViewportSize({ width, height: 844 });
  const more = page.locator("[data-mobile-toolbar-more]");
  const layer = page.locator("[data-mobile-toolbar-actions]");
  const stats = page.locator("[data-mobile-toolbar-stats]");
  const files = page.locator("[data-mobile-toolbar-file]");
  const popover = page.locator(".session-info-popover");
  await resize(390);
  await stats.click();
  await popover.waitFor();
  await more.click();
  await popover.waitFor({ state: "hidden" });
  await layer.waitFor();
  assert.equal(await more.getAttribute("aria-expanded"), "true");
  for (const button of [stats, files]) {
    assert.ok(await button.isDisabled());
    assert.equal(await button.getAttribute("aria-hidden"), "true");
    assert.equal(await button.evaluate((node) => node.tabIndex), -1);
  }
  await page.keyboard.press("Escape");
  await layer.waitFor({ state: "hidden" });
  assert.equal(await more.getAttribute("aria-expanded"), "false");
  for (const button of [stats, files]) assert.ok(await button.isEnabled());
  await more.click();
  await layer.waitFor();
  await page.locator(".chat-input-textarea:visible").click();
  await layer.waitFor({ state: "hidden" });
  await more.click();
  await layer.waitFor();
  await resize(600);
  await more.waitFor({ state: "hidden" });
  await page.locator('[data-mobile-toolbar-action="tools"]').waitFor();
  await resize(390);
  await more.waitFor();
  assert.equal(await more.getAttribute("aria-expanded"), "false", "resize must dismiss More");
}

// Hold the first subscription without closing a live stream. A later handshake
// must fetch what happened elsewhere; waiting for a reconnect can take forever.
export async function checkFirstHandshake(context, base) {
  const page = await context.newPage();
  let reads = 0, streams = 0;
  const commands = [];
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined });
    document.hasFocus = () => false;
  });
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path === '/api/agent/selected/events') streams++;
    if (path === '/api/agent/selected' && req.method() === 'POST') commands.push(req.postDataJSON().type);
  });
  await page.route(url => url.pathname === '/api/sessions/selected', async route => {
    if (++reads !== 1) return route.continue();
    const data = await (await route.fetch()).json();
    data.context.messages[0].content = [{ type: 'text', text: 'Before the other tab finished' }];
    data.snapshotRevision = 'previous-generation';
    return route.fulfill({ json: data });
  });
  try {
    await page.goto(`${base}/?session=selected`, { waitUntil: 'domcontentloaded' });
    const row = page.locator('[data-entry-id="input"]:not([data-message-role])');
    await row.filter({ hasText: 'Before the other tab finished' }).waitFor();
    assert.deepEqual([streams, reads], [0, 1]);
    await page.evaluate(() => {
      document.hasFocus = () => true;
      window.dispatchEvent(new Event('focus'));
    });
    await row.filter({ hasText: 'A selected chat message' }).waitFor({ timeout: 6000 });
    assert.deepEqual([streams, reads], [1, 2]);
    assert.ok(!commands.some(type => ['prompt', 'steer', 'follow_up', 'abort'].includes(type)));
    console.log('PASS: waiting tab caught up on its first handshake with no prompt');
  } finally {
    await page.close();
  }
}

export async function checkInitialOutage(context, base) {
  const page = await context.newPage();
  const failed = new Set();
  const list = '/api/sessions', detail = `${list}/other`;
  await page.route(url => [list, detail].includes(url.pathname), route => {
    const path = new URL(route.request().url()).pathname;
    if (failed.has(path)) return route.continue();
    failed.add(path);
    return route.fulfill({ status: 503, json: { error: 'synthetic brief outage' } });
  });
  try {
    await page.goto(`${base}/?session=other`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-entry-id="input"]:not([data-message-role])').filter({ hasText: 'Other quartzmarker message' }).waitFor({ timeout: 12000 });
    assert.deepEqual(failed, new Set([list, detail]));
    assert.equal(new URL(page.url()).searchParams.get('session'), 'other');
    await page.locator('[data-row-key$=":other"] a[aria-current="true"]').first().waitFor();
    console.log('PASS: failed initial detail and list recover the requested link without a reload');
  } finally {
    await page.close();
  }
}
