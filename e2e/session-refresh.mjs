// Run after a production-mode staging build. Uses only a disposable HOME and
// synthetic sessions. Delay just the catalogue to test the real dependency.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const home = mkdtempSync(join(tmpdir(), 'pi-refresh-'));
const agent = join(home, 'agent');
const cwd = join(home, 'workspace');
const sessions = join(agent, 'sessions', 'test');
mkdirSync(sessions, {recursive:true});
mkdirSync(cwd);
const stamp = '2026-01-01T00:00:00.000Z';
const path = id => join(sessions, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
function fixture(id, text, parent) {
  const rows = [{type:'session',version:3,id,timestamp:stamp,cwd,parentSession:parent && path(parent)}];
  if (parent) rows.push({type:'custom',customType:'pi-web:subagent',id:'meta',parentId:null,timestamp:stamp,
    data:{version:1,parentSessionId:parent,parentSessionPath:path(parent),profile:'demo',description:`Child ${id}`}});
  rows.push({type:'message',id:'input',parentId:parent?'meta':null,timestamp:stamp,
    message:{role:'user',content:[{type:'text',text}],timestamp:Date.parse(stamp)}});
  writeFileSync(path(id),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
}
fixture('selected','A selected chat message');
fixture('other','Other chat message');
for(let i=0;i<1760;i++) fixture(`child-${i}`, `needle${i} `+'context '.repeat(181),i<9?'selected':'other');
const probe=createServer();
probe.listen(0,'127.0.0.1');await once(probe,'listening');
const port=probe.address().port;
await new Promise(resolve=>probe.close(resolve));
const base=`http://127.0.0.1:${port}`;
const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p',String(port)],{
  env:{PATH:process.env.PATH,HOME:home,PI_CODING_AGENT_DIR:agent,PI_OFFLINE:'1',NEXT_TELEMETRY_DISABLED:'1'},
  stdio:['ignore','ignore','inherit'],
});
const exit=once(server,'exit');
let browser;
try {
  for(let i=0;i<60;i++) {
    if((await fetch(base).catch(()=>null))?.ok) break;
    assert.equal(server.exitCode,null);await delay(200);
  }
  const baseline=process.env.PIWEB_BASELINE==='1';
  const full=await (await fetch(base+'/api/sessions')).json();
  const compact=await (await fetch(base+'/api/sessions?summary=1&sidebar=1')).json();
  console.log('cold fixture loaded',full.sessions.length, 'full/compact bytes',JSON.stringify(full).length,JSON.stringify(compact).length);
  assert.equal(compact.sessions.length,1762);
  if(!baseline) {
    assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length/2);
    assert.equal(compact.sessions.find(s=>s.id==='child-1').firstMessage,'');
    assert.match((await (await fetch(base+'/api/sessions')).json()).sessions.find(s=>s.id==='child-1').firstMessage,/needle1/);
  }
  browser=await chromium.launch({channel:process.env.PIWEB_BROWSER_CHANNEL});
  const page=await browser.newPage({locale:'en-US',serviceWorkers:'block'});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  let listCalls=0,detailCalls=0,listed=false,delayList=true;
  const catalogue=[];
  await page.route('**/api/sessions*',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/api/sessions') {
      listCalls++;
      catalogue.push(url.search);
      if(delayList && !url.searchParams.has('hydrate')) await delay(2500);
      listed=true;
    }
    await route.continue();
  });
  page.on('request',r=>{if(new URL(r.url()).pathname==='/api/sessions/selected')detailCalls++;});
  for(const mode of ['url','reload','remembered']) {
    listed=false;listCalls=detailCalls=catalogue.length=0;
    const start=performance.now();
    if(mode==='reload') await page.reload();
    else await page.goto(base+(mode==='url'?'/?session=selected':'/'));
    await page.locator('[data-entry-id]').getByText('A selected chat message',{exact:true}).waitFor();
    console.log({mode,chatMs:Math.round(performance.now()-start),listed,detailCalls});
    if(!baseline) assert.equal(listed,false,'chat waited for the catalogue');
    while(!listed && performance.now()-start<9000) await delay(100);
    assert.ok(listed);
    await delay(1050);
    assert.equal(detailCalls,1);
    // The SDK may append a settings entry on opening the target. Only
    // hydrate when the summary actually contains pending rows, never force.
    if(!baseline) {
      assert.equal(catalogue[0],'?summary=1&sidebar=1');
      assert.ok(listCalls<=2);
      if(listCalls===2) assert.equal(catalogue[1],'?hydrate=1&sidebar=1');
    }
    assert.equal(new URL(page.url()).searchParams.get('session'),'selected');
  }
  if(!baseline) {
    delayList=false;
    await page.locator('button[aria-label="Agents"]:visible').first().click();
    await page.getByPlaceholder('Search agents').fill('needle1');
    await page.getByText('Child child-1',{exact:true}).waitFor();
    await page.getByText('Child child-2',{exact:true}).waitFor({state:'hidden'});
    // A fast empty or complete list must not win a race with a valid detail.
    for (const empty of [false,true]) {
      detailCalls=0;
      await page.route('**/api/sessions/selected?*',async route=>{
        await delay(850);await route.continue();
      },{times:1});
      if(empty) await page.route('**/api/sessions?summary=*',route=>route.fulfill({json:{sessions:[], sessionListVersion:0}}),{times:1});
      await page.reload();
      await page.locator('[data-entry-id]').getByText('A selected chat message',{exact:true}).waitFor();
      assert.equal(detailCalls,1);
    }
    await page.route('**/api/sessions/other?*',async route=>{
      await page.unroute('**/api/sessions/other?*');
      await route.fulfill({status:503,json:{error:'synthetic'}});
    });
    await page.goto(base+'/?session=other');
    await page.locator('[data-entry-id]').getByText('Other chat message',{exact:true}).waitFor();
    console.log('agent search and initial failure fallback OK');
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  const timeout=setTimeout(()=>server.kill('SIGKILL'),5000);
  await exit;clearTimeout(timeout);
  rmSync(home,{recursive:true,force:true});
}
