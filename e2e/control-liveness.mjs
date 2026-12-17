// Offline regression with a fresh Chromium profile and disposable loopback origin.
// EDGE: PIWEB_BROWSER_CHANNEL=msedge node e2e/control-liveness.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { chromium } from 'playwright';

function browserModule(name) {
  const source = readFileSync(new URL(`../lib/${name}.ts`, import.meta.url), 'utf8');
  const code = ts.transpile(source, {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022});
  return `(() => {const exports = {}; ${code}\nObject.assign(window, exports);})();`;
}
const fixture = ['agent-client', 'stream-budget'].map(browserModule).join('\n');
const open = new Set();
const commands = [];
let peak = 0;
const server = createServer((req, res) => {
  if (req.url === '/stream') {
    open.add(res);
    peak = Math.max(peak,open.size);
    res.on('close', () => open.delete(res));
    res.writeHead(200, {'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    res.write('data: {"type":"connected"}\n\n');
  } else if (req.method === 'POST') {
    let body = '';
    req.on('data', part => { body += part; });
    req.on('end', () => {
      const command = JSON.parse(body);
      commands.push(command.streamingBehavior || command.type);
      res.end('{"success":true}');
    });
  } else {
    res.setHeader('Content-Type','text/html');
    res.end('<!doctype html><title>stream budget fixture</title>');
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({channel: process.env.PIWEB_BROWSER_CHANNEL}).catch(e => { server.close(); throw e; });
try {
  const context = await browser.newContext();
  const tabs = [];
  // Create all tabs before opening any streams: navigation itself competes
  // with a saturated HTTP/1 pool.
  for (let i = 0; i < 5; ++i) {
    const page = await context.newPage();
    await page.goto(url);
    await page.addScriptTag({content:fixture});
    // Headless Chromium reports *all* pages as focused, unlike desktop Edge.
    await page.evaluate(focused => {
      window.focused = focused;
      document.hasFocus = () => window.focused;
    }, i === 1);
    tabs.push(page);
  }
  const control = tabs.at(-1);
  for (const page of tabs) await page.evaluate(() => {
    window.commands = () => Promise.all([
      sendAgentCommand('fixture',{type:'abort'}),
      sendAgentCommand('fixture',{type:'prompt',streamingBehavior:'steer',message:'fixture'}),
    ]);
  });
  await control.evaluate(() => {
    window.raw = Array.from({length:6}, () => new EventSource('/stream'));
  });
  await control.waitForFunction(() => raw.every(s => s.readyState === 1),null,{timeout:5000});
  await control.evaluate(() => { window.pending = commands(); });
  await delay(500);
  assert.equal(commands.length,0,'control: commands unexpectedly made it through six pinned sockets');
  await control.evaluate(() => { raw.forEach(s => s.close()); return pending; });
  assert.deepEqual(commands.splice(0).sort(),['abort','steer']);
  await delay(150);
  assert.equal(open.size,0);
  peak = 0;
  for (const page of tabs) {
    await page.evaluate(() => {
      window.agent = agentEventSource('/stream');
      window.panel = reserveStream('panel', () => {
        const eventSource = new EventSource('/stream');
        return () => eventSource.close();
      });
    });
    await delay(40);
  }
  await tabs[1].evaluate(() => { window.focused = false; });
  await control.bringToFront();
  await control.evaluate(() => { window.focused = true; window.dispatchEvent(new Event('focus')); });
  await control.waitForFunction(() => agent.readyState === 1, null, {timeout:5500});
  await delay(650);
  assert.ok(open.size >= 2 && open.size <= 4, `unexpected stream count ${open.size}`);
  assert.ok(peak <= 4, `too many streams: ${peak}`);
  const ms = await control.evaluate(async () => {
    const start = performance.now();
    await Promise.race([commands(),new Promise((_, reject) => setTimeout(() => reject(Error('controls blocked')),2500))]);
    return Math.round(performance.now()-start);
  });
  assert.deepEqual(commands.splice(0).sort(),['abort','steer']);
  for(const page of tabs) await page.evaluate(() => { agent.close(); panel(); });
  await delay(400);
  assert.equal(open.size,0);
  assert.equal(await control.evaluate(async () => (await navigator.locks.query()).held.length),0);
  console.log({tabs:tabs.length,requestedStreams:10,peak,controlLatencyMs:ms,leaked:open.size});
  // Simulate the insecure-LAN fallback: only the focused tab can hold sockets.
  peak = 0;
  for (const page of tabs) await page.evaluate(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined });
    window.agent = agentEventSource('/stream');
    window.panel = reserveStream('panel', () => {
      const s = new EventSource('/stream');
      return () => s.close();
    });
  });
  await control.waitForFunction(() => agent.readyState === 1,null,{timeout:2500});
  await delay(150);
  assert.equal(open.size,2);
  await control.evaluate(() => { window.focused = false; window.dispatchEvent(new Event('blur')); });
  await tabs[2].evaluate(() => { window.focused = true; window.dispatchEvent(new Event('focus')); });
  await tabs[2].waitForFunction(() => agent.readyState === 1,null,{timeout:2500});
  await tabs[2].evaluate(() => commands());
  assert.deepEqual(commands.splice(0).sort(),['abort','steer']);
  for(const page of tabs) await page.evaluate(() => { agent.close(); panel(); });
  await delay(250);
  assert.equal(open.size,0);
  assert.ok(peak<=4);
  console.log({withoutWebLocks:true,peak,leaked:open.size});
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
