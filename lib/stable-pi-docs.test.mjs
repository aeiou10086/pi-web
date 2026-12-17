import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createJiti } from 'jiti';

const tmp = fileURLToPath(new URL('../tmp/', import.meta.url));
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, 'stable-docs-'));
  const saved = { ...process.env };
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'workspace');
  const store = join(root, 'docs-store');
  const blue = join(root, 'blue');
  const green = join(root, 'green');
  Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' });
  t.after(() => {
    for (const key of ['PI_CODING_AGENT_DIR', 'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK', 'PI_TELEMETRY', 'PI_PACKAGE_DIR']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(agentDir);
  mkdirSync(cwd);
  for (const slot of [blue, green]) {
    mkdirSync(join(slot, 'docs'), {recursive:true});
    mkdirSync(join(slot, 'examples'));
    writeFileSync(join(slot, 'README.md'), 'fixture');
    writeFileSync(join(slot, 'docs', 'extensions.md'), 'extensions');
    writeFileSync(join(slot, 'examples', 'sample.ts'), 'export {};');
  }
  return {root, agentDir, cwd, store, blue, green};
}
const load = () => createJiti(import.meta.url).import('./stable-pi-docs.ts');

test('equal docs share a verified snapshot; changes never overwrite previous docs', async t => {
  const { store, blue, green } = fixture(t);
  const { snapshotPiDocs } = await load();
  const first = snapshotPiDocs(blue, store);
  assert.equal(snapshotPiDocs(green, store), first);
  writeFileSync(join(green, 'docs/extensions.md'), 'updated');
  assert.notEqual(snapshotPiDocs(green, store), first);
  assert.equal(readFileSync(join(first, 'docs/extensions.md'), 'utf8'), 'extensions');
  rmSync(join(first, 'examples/sample.ts'));
  assert.throws(() => snapshotPiDocs(blue, store), /mismatch/);
});

test('custom, forced, extension-owned and unrecognised prompts are untouched', async t => {
  const {store, blue} = fixture(t);
  const {stableDocsExtension} = await load();
  let handler;
  stableDocsExtension(blue, store).factory({on(name, cb) { assert.equal(name, 'before_agent_start'); handler = cb; }});
  const systemPrompt = `<docs>\n${blue}/README.md ${blue}/docs ${blue}/examples\n</docs>`;
  for (const options of [{sections:{},customPrompt:'mine'}, {sections:{},forceSystemPrompt:''}, {sections:{docs:'custom'}}]) {
    const before = structuredClone(options);
    handler({systemPrompt, systemPromptOptions: options});
    assert.deepEqual(options, before);
  }
  const options = {sections:{}};
  handler({systemPrompt:'<docs>\nother docs\n</docs>', systemPromptOptions:options});
  assert.deepEqual(options.sections, {});
});

function respond() {
  const item = { id:'msg_fixture', type:'message', role:'assistant', status:'completed',
    content:[{type:'output_text', text:'ok', annotations:[]}] };
  const response = {id:'resp_fixture', object:'response', model:'fixture', created_at:1};
  const events = [
    ['response.created', {response:{...response,status:'in_progress',output:[]}}],
    ['response.output_item.added', {output_index:0,item:{...item,status:'in_progress',content:[]}}],
    ['response.output_item.done', {output_index:0,item}],
    ['response.completed', {response:{...response,status:'completed',output:[item]}}],
  ];
  return new Response(events.map(([type,data], sequence_number) =>
    `event: ${type}\ndata: ${JSON.stringify({type,sequence_number,...data})}\n\n`).join(''),
    {headers:{'content-type':'text/event-stream'}});
}

test('Responses wire: restart + 继续 keeps the existing input prefix, tools and cache key', {timeout: 30000}, async t => {
  const {agentDir,cwd,store,blue,green} = fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:1/v1/responses');
    requests.push(JSON.parse(init.body));
    return respond();
  });
  const {snapshotPiDocs,stableDocsExtension} = await load();
  const peer = process.env.PIWEB_TEST_SDK_PEER;
  const actual = peer && join(peer,'node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const primary = await import('@earendil-works/pi-coding-agent');
  writeFileSync(join(agentDir,'models.json'), JSON.stringify({providers:{localfixture:{
    api:'openai-responses',baseUrl:'http://127.0.0.1:1/v1',apiKey:'dummy-local-only',
    models:[{id:'fixture',name:'fixture',reasoning:false,input:['text'],contextWindow:600000,maxTokens:512}]
  }}}));
  async function run(slot, stable, file) {
    if (actual) delete process.env.PI_PACKAGE_DIR;
    else process.env.PI_PACKAGE_DIR = slot; // simulate two installation paths on CI
    const sdk = actual && slot === green ? await import(actual) : primary;
    if (actual) slot = sdk.getPackageDir();
    const manager = file ? sdk.SessionManager.open(file) : sdk.SessionManager.create(cwd,join(agentDir,'sessions'));
    const runtime = await sdk.ModelRuntime.create({authPath:join(agentDir,'auth.json'),modelsPath:join(agentDir,'models.json'),
      modelsStorePath:join(agentDir,'models-store.json'),allowModelNetwork:false,refreshOnCreate:false});
    const model = runtime.getModel('localfixture','fixture');
    assert.equal(model?.provider,'localfixture');
    const settingsManager = sdk.SettingsManager.inMemory({cacheWarming:'off',transport:'sse',retry:{enabled:false},compaction:{enabled:false}});
    const loader = new sdk.DefaultResourceLoader({cwd,agentDir,settingsManager,noExtensions:true,noSkills:true,
      noThemes:true,noPromptTemplates:true,noContextFiles:true,
      extensionFactories:stable ? [stableDocsExtension(slot,snapshotPiDocs(slot,store))] : []});
    await loader.reload();
    const {session} = await sdk.createAgentSession({cwd,agentDir,modelRuntime:runtime,model,settingsManager,
      sessionManager:manager,resourceLoader:loader,tools:['read','bash'],thinkingLevel:'off'});
    try {
      await session.bindExtensions({mode:'rpc'});
      if (!file) await session.prompt('first exchange',{source:'rpc'});
      await session.prompt(file ? '继续' : 'long synthetic history '.repeat(5000),{source:'rpc'});
      assert.equal(session.messages.at(-1).stopReason, 'stop',session.messages.at(-1).errorMessage);
      assert.equal(requests.at(-1).prompt_cache_key, manager.getSessionId());
      return manager.getSessionFile();
    } finally { session.dispose(); }
  }
  for (const stable of [false,true]) {
    const file = await run(blue,stable);
    assert.ok(file);
    await run(green,stable,file);
    assert.equal(requests.length,3);
    const [,before,after] = requests.splice(0);
    assert.equal(before.prompt_cache_key,after.prompt_cache_key);
    assert.ok(before.tools?.length >= 2);
    assert.deepEqual(before.tools, after.tools);
    assert.equal(fingerprint({...before, input: null}), fingerprint({...after, input: null}), 'wire parameters changed');
    const prefix = after.input.slice(0,before.input.length);
    assert.ok(before.input.some(item => item.role === 'assistant'));
    assert.equal(fingerprint(before.input.slice(1)),fingerprint(prefix.slice(1)), 'history changed across restart');
    assert.ok(JSON.stringify(after.input.at(-1)).includes('继续'));
    if (actual) console.log({stable, inputs:before.input.length, prefixBytes:JSON.stringify(before.input).length,
      prefixA:fingerprint(before.input),prefixB:fingerprint(prefix),tools:fingerprint(after.tools),keyEqual:before.prompt_cache_key===after.prompt_cache_key});
    assert.equal(fingerprint(before.input)===fingerprint(prefix),stable);
    if (stable) {
      assert.ok(JSON.stringify(prefix).includes(store));
      assert.ok(!JSON.stringify(prefix).includes(blue));
      assert.ok(!JSON.stringify(prefix).includes(green));
    }
  }
});
