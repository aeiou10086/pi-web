import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';
const { fetchInitialSession, takeInitialSession } = await createJiti(import.meta.url).import('./initial-session.ts');

const snapshot = {
  sessionId:'demo', info:{id:'demo',cwd:'/sample',projectKey:'workspace'},
  context:{messages:[{role:'user',content:'synthetic input'}]},
  treeFormat:'summary', tree:[], toolNames:['read'], wrapperRebuilt:true,
};

test('handoff only serves the exact initial selection once and keeps the forced-read response',async t=>{
  const req=t.mock.method(globalThis,'fetch',async()=>Response.json(snapshot));
  const row=await fetchInitialSession('demo',new AbortController().signal);
  assert.deepEqual(row,snapshot.info);
  assert.equal(takeInitialSession({...row}),undefined);
  assert.deepEqual(takeInitialSession(row),snapshot);
  assert.equal(takeInitialSession(row),undefined);
  assert.equal(req.mock.callCount(),1);
  assert.equal(req.mock.calls[0].arguments[0],'/api/sessions/demo?deferThinking=1&deferMedia=1&tree=summary&force=1');
  assert.equal(req.mock.calls[0].arguments[1].cache,'no-store');
});

test('reject wrong identity, missing body, stale navigation and missing session',async t=>{
  const req=t.mock.method(globalThis,'fetch');
  for(const body of [{...snapshot,sessionId:'old'},{...snapshot,info:{id:'other',cwd:'/example'}},{...snapshot,context:null},{...snapshot,tree:null},null]){
    req.mock.mockImplementation(async()=>body?Response.json(body):new Response(null,{status:404}));
    assert.equal(await fetchInitialSession('demo',new AbortController().signal),null);
  }
  req.mock.mockImplementation(async()=>Response.json(snapshot));
  assert.equal(await fetchInitialSession('demo',AbortSignal.abort()),null);
});
