import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { PromptAdmission } from './prompt-admission.ts';
import { createJiti } from 'jiti';
const { sendAgentCommand } = await createJiti(import.meta.url).import('../lib/agent-client.ts');

// Run the actual send/stop/steer callbacks against controllable SSE readiness
// and HTTP acknowledgements, not a second implementation of their ordering.
const source = readFileSync(new URL('./useAgentSession.ts',import.meta.url),'utf8');
const handlers = ['handleSend','handleAbort','sendStreamingPrompt'].map(name => {
  const start = source.indexOf(`  const ${name} = useCallback(`);
  const end = source.indexOf('\n  }, [',start);
  assert.ok(start > 0 && end > start);
  return `${source.slice(start,end)}\n  });`;
}).join('\n');
function fixture() {
  const ready = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const posts = [], draft = [], notices = [];
  const ref = current => ({current});
  const noop = () => {};
  const state = {
    useCallback: cb => cb, PromptAdmission, session: {id:'s'}, sessionIdRef:ref('s'), sessionPropIdRef:ref('s'),
    isNew:false, sessionHookMountedRef:ref(true), agentRunningRef:ref(false), bashRunningRef:ref(false),
    sdkAgentActiveRef:ref(false), stopRequestRef:ref(null), isCompactingRef:ref(false), promptRunIdRef:ref({}),
    rpcPromptPendingRef:ref(false), messagesRef:ref([]), pendingScrollToUserRef:ref(false), optimisticUserMessageKeyRef:ref(null),
    composerDraftKey:'s', restoreSubmission:text=>draft.unshift(text), userMessageKey:()=> 'key',
    cancelEventStreamGrace:noop, setAgentRunning:noop, setAgentPhase:noop, setMessages:noop, dispatch:noop,
    setStoppingSessionId:noop, setPromptAnchorActive:noop, settleUiStage:()=>{state.agentRunningRef.current=false;},
    addNotice:m=>notices.push(m), waitForPromptSettlement:noop, isPromptRejectedError:e=>e.rejected,
    reconcileAgentState:async()=>true, ensureEventsConnected:()=>ready.promise,
    sendAgentCommand:async(sid,cmd,options)=>{
      assert.equal(sid,'s');
      posts.push(cmd.streamingBehavior ?? cmd.type);
      if(cmd.type==='abort') assert.ok(options.signal || options.timeoutMs);
      if(cmd.type==='prompt'&&!cmd.streamingBehavior) return ack.promise;
    },
  };
  const h=runInNewContext(stripTypeScriptTypes(handlers+'\n;({handleSend,handleAbort,sendStreamingPrompt})'),state);
  return {...h, state, ready, ack, posts, draft, notices};
}

test('Stop before connection cancels locally and restores unsent text in order',async()=>{
  const f=fixture();
  const p=f.handleSend('original');
  const q=f.sendStreamingPrompt('next','steer');
  await f.handleAbort();
  f.ready.resolve();
  await Promise.all([p,q]);
  assert.deepEqual(f.posts,[]);
  assert.deepEqual(f.draft,['original','next']);
  assert.equal(f.state.agentRunningRef.current,false);
});

test('steer and follow-up cannot overtake original or each other',async()=>{
  const f=fixture();
  const p=f.handleSend('original');
  const a=f.sendStreamingPrompt('second','steer');
  const b=f.sendStreamingPrompt('third','followUp');
  assert.deepEqual(f.posts,[]);
  f.ready.resolve(); await tick();
  assert.deepEqual(f.posts,['prompt']);
  f.ack.resolve(); await Promise.all([p,a,b]);
  assert.deepEqual(f.posts,['prompt','steer','followUp']);
});

for(const event of ['accept','observeStart']) test(`Stop in transit waits for ${event} and sends once`,async()=>{
  const f=fixture();
  f.ready.resolve();const p=f.handleSend('original');await tick();
  const stop=f.handleAbort(); await f.handleAbort();
  assert.deepEqual(f.posts,['prompt']);
  if(event==='accept') f.ack.resolve(); else f.state.promptRunIdRef.current.admission.observeStart();
  await stop; f.ack.resolve();await p;
  assert.deepEqual(f.posts,['prompt','abort']);
  assert.deepEqual(f.notices,[]);
});

test('session changed before dispatch: no late prompt or insert',async()=>{
  const f=fixture();const p=f.handleSend('original');const q=f.sendStreamingPrompt('next','steer');
  f.state.sessionIdRef.current='another';f.ready.resolve();await Promise.all([p,q]);
  assert.deepEqual(f.posts,[]); assert.deepEqual(f.draft,['original','next']);
});

for (const rejected of [true,false]) test(`negative ACK vs unknown transport: rejected=${rejected}`,async()=>{
  const f=fixture();f.ready.resolve();const p=f.handleSend('original');await tick();
  const q=f.sendStreamingPrompt('next','followUp');
  f.ack.reject(Object.assign(new Error('network'),{rejected}));
  await Promise.all([p,q]);assert.deepEqual(f.posts,['prompt']);
  assert.deepEqual(f.draft,rejected?['original','next']:['next']);
});

test('preflight only is not a running SDK turn; late admission cannot fire a timed-out Stop',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(globalThis,'fetch',async()=>Response.json({running:true,state:{isPromptRunning:true,isStreaming:false}}));
  const a=new PromptAdmission(assert.fail);a.dispatch('s');
  let count=0;
  const stop=a.stop('s',async()=>{count++;});
  t.mock.timers.tick(300);await tick();
  assert.equal(count,0);
  t.mock.timers.tick(5000);await assert.rejects(stop,/not confirmed/);
  a.accept();await tick();assert.equal(count,0);
});

test('Stop timeout aborts the underlying queued fetch, no retry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let requestSignal;
  const fetch=t.mock.method(globalThis,'fetch',(_,options)=>new Promise((_,reject)=>{
    requestSignal=options.signal;
    requestSignal.addEventListener('abort',()=>reject(requestSignal.reason));
  }));
  const a=new PromptAdmission(assert.fail);a.dispatch('s');a.accept();
  const stop=a.stop('s',signal=>sendAgentCommand('s',{type:'abort'},{signal}));
  t.mock.timers.tick(5001);await assert.rejects(stop,/not confirmed/);
  assert.ok(requestSignal.aborted);assert.equal(fetch.mock.callCount(),1);
});
