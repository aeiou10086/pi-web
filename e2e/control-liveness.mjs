// Offline HTTP/1.1 regression: node e2e/control-liveness.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import ts from 'typescript';

// Serve the actual client modules, including their extensionless relative imports.
const modules = new Map();
for (const name of ['errors', 'missing-cwd', 'agent-client', 'page-debug', 'stream-budget']) {
  const source = readFileSync(new URL(`../lib/${name}.ts`, import.meta.url), 'utf8');
  modules.set(`/${name}`, ts.transpile(source, {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
  }));
}

const open = new Set();
const commands = [];
let peak = 0;
const server = createServer((req, res) => {
  if (modules.has(req.url)) {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(modules.get(req.url));
  } else if (req.url === '/stream') {
    open.add(res);
    peak = Math.max(peak, open.size);
    res.on('close', () => open.delete(res));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: {"type":"connected"}\n\n');
  } else if (req.method === 'POST' && req.url === '/api/agent/fixture') {
    let body = '';
    req.on('data', part => { body += part; });
    req.on('end', () => {
      const command = JSON.parse(body);
      commands.push(command.type === 'prompt' ? command.streamingBehavior : command.type);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"success":true}');
    });
  } else if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>stream budget fixture</title><link rel="icon" href="data:,">');
  } else {
    res.writeHead(404).end();
  }
});

async function waitForCount(expected) {
  const deadline = Date.now() + 3000;
  while (open.size !== expected && Date.now() < deadline) await delay(25);
  assert.equal(open.size, expected, 'live SSE responses');
}

async function prepare(page, withLocks) {
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async enabled => {
    // Headless Chromium can report every page focused. Keep real pages, sockets,
    // BroadcastChannels and (in the first scenario) the native lock manager.
    window.focused = false;
    document.hasFocus = () => window.focused;
    if (!enabled) Object.defineProperty(navigator, 'locks', { value: undefined });
    if (Boolean(navigator.locks) !== enabled) throw Error('Unexpected Web Locks availability');
    const { sendAgentCommand } = await import('/agent-client');
    const { trackEventSource, listTrackedEventSources, readHttpProtocol } = await import('/page-debug');
    const { agentEventSource, reserveStream } = await import('/stream-budget');
    if (readHttpProtocol() !== 'http/1.1') throw Error('Expected HTTP/1.1');
    window.controls = () => {
      const signal = AbortSignal.timeout(2500);
      return Promise.all([
        sendAgentCommand('fixture', { type: 'abort' }, { signal }),
        sendAgentCommand('fixture', { type: 'prompt', streamingBehavior: 'steer', message: 'fixture' }, { signal }),
      ]);
    };
    window.tracked = listTrackedEventSources;
    window.subscribe = () => {
      window.connected = false;
      window.agent = agentEventSource(() => trackEventSource('agent', new EventSource('/stream')));
      window.agent.onmessage = event => { window.connected = JSON.parse(event.data).type === 'connected'; };
      window.agent.onerror = () => { window.connected = false; };
      window.releasePanel = reserveStream('panel', () => {
        const source = trackEventSource('file-watch', new EventSource('/stream'));
        return () => source.close();
      });
    };
  }, withLocks);
}

async function saturationCheck(page) {
  // Negative control: prove this browser really queues POSTs behind six raw streams.
  await page.evaluate(() => {
    window.raw = Array.from({ length: 6 }, () => new EventSource('/stream'));
  });
  await page.waitForFunction(() => window.raw.every(s => s.readyState === 1), null, { timeout: 5000 });
  assert.equal(open.size, 6);
  await page.evaluate(() => { window.pending = window.controls(); });
  await delay(500);
  assert.equal(commands.length, 0, 'six pinned sockets did not block controls');
  await page.evaluate(() => {
    window.raw.forEach(s => s.close());
    return window.pending;
  });
  assert.deepEqual(commands.splice(0).sort(), ['abort', 'steer']);
  await waitForCount(0);
}

async function focus(page) {
  await page.bringToFront();
  await page.evaluate(() => {
    window.focused = true;
    window.dispatchEvent(new Event('focus'));
  });
}

async function waitForPair(page) {
  await page.waitForFunction(() => {
    const sources = window.tracked();
    return window.connected && window.agent.readyState === 1 && sources.length === 2
      && sources.every(source => source.state === 'open');
  }, null, { timeout: 5500, polling: 50 });
}

// The first foreground chat can be a side chat. When it closes, the main
// chat must not pin the borrowed panel slot or need a fresh handshake.
async function checkPanelHandoff(context, withLocks) {
  const shared = await context.newPage();
  const front = await context.newPage();
  await prepare(shared, withLocks);
  await prepare(front, withLocks);
  await focus(front);
  if (withLocks) {
    await shared.evaluate(() => window.subscribe());
    await waitForPair(shared);
  }
  await front.evaluate(async () => {
    const { reserveStream } = await import('/stream-budget');
    window.handshakes = [];
    window.attach = (kind, label) => reserveStream(kind, () => {
      const source = new EventSource('/stream');
      source.onmessage = () => window.handshakes.push(label);
      return () => source.close();
    });
    window.closeSide = window.attach('agent', 'side');
  });
  const waitFor = label => front.waitForFunction(name => window.handshakes.includes(name), label, { timeout: 5000 });
  await waitFor('side');
  await front.evaluate(() => { window.closeMain = window.attach('agent', 'main'); });
  await waitFor('main');
  const expected = withLocks ? 4 : 2;
  await waitForCount(expected);
  await front.evaluate(() => {
    window.closeTerminal = window.attach('panel', 'terminal');
    window.closeSide();
  });
  await waitFor('terminal');
  await waitForCount(expected);
  await front.evaluate(() => window.controls());
  assert.deepEqual(commands.splice(0).sort(), ['abort', 'steer']);
  assert.deepEqual(await front.evaluate(() => window.handshakes), ['side', 'main', 'terminal']);
  await front.evaluate(() => { window.closeMain(); window.closeTerminal(); });
  if (withLocks) await shared.evaluate(() => { window.agent.close(); window.releasePanel(); });
  await waitForCount(0);
  assert.ok(peak <= expected, `handoff exceeded budget: ${peak}`);
  await Promise.all([shared.close(), front.close()]);
  console.log('PASS: borrowed slot returned without reconnecting main chat', { withLocks });
}

async function exercise(context, withLocks) {
  const tabs = [];
  // Load everything before competing for the origin's connection pool.
  for (let i = 0; i < 5; ++i) {
    const page = await context.newPage();
    await prepare(page, withLocks);
    tabs.push(page);
  }
  const previous = tabs[1];
  const control = tabs.at(-1);
  if (withLocks) await saturationCheck(control);
  peak = 0;
  await focus(previous);
  // Fill both shared slots first, forcing a foreground handoff under contention.
  await tabs[0].evaluate(() => window.subscribe());
  if (withLocks) await waitForPair(tabs[0]);
  for (const page of tabs.slice(1)) await page.evaluate(() => window.subscribe());
  await waitForPair(previous);
  const expected = withLocks ? 4 : 2;
  await waitForCount(expected);
  await previous.evaluate(() => {
    window.focused = false;
    window.dispatchEvent(new Event('blur'));
  });
  await focus(control);
  await waitForPair(control);
  await previous.waitForFunction(() => !window.connected && window.tracked().length === 0,
    null, { timeout: 3000, polling: 50 });
  await waitForCount(expected);
  const start = performance.now();
  await control.evaluate(() => window.controls());
  const controlLatencyMs = Math.round(performance.now() - start);
  assert.deepEqual(commands.splice(0).sort(), ['abort', 'steer']);
  assert.equal(open.size, expected, 'streams dropped during controls');
  assert.ok(peak <= 4, `too many simultaneous streams: ${peak}`);

  // Dispose waiters as well as owners; check before context shutdown can hide leaks.
  await Promise.all(tabs.map(page => page.evaluate(() => {
    window.agent.close();
    window.releasePanel();
    window.dispatchEvent(new Event('focus'));
  })));
  await waitForCount(0);
  await delay(400);
  for (const page of tabs) {
    assert.deepEqual(await page.evaluate(() => [window.agent.readyState, window.tracked().length]), [2, 0]);
  }
  if (withLocks) {
    const { held, pending } = await control.evaluate(() => navigator.locks.query());
    assert.deepEqual(held, []);
    assert.deepEqual(pending, []);
  }
  assert.equal(open.size, 0);
  console.log({ withLocks, tabs: tabs.length, requestedStreams: tabs.length * 2, peak, controlLatencyMs, leaked: open.size });
}

server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const withLocks of [true, false]) {
    const context = await browser.newContext();
    try {
      await exercise(context, withLocks);
      await checkPanelHandoff(context, withLocks);
    } finally {
      await context.close();
    }
  }
} finally {
  server.close();
  server.closeAllConnections();
  await browser?.close();
}
