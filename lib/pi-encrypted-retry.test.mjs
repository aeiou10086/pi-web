import test from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableAssistantError, retryAssistantCall, retryDelayMs } from '../node_modules/@earendil-works/pi-ai/dist/utils/retry.js';

const encryptedError = 'glm-gateway API error (400): {"message":"The encrypted content for item rs_fixture could not be verified. Reason: Encrypted content could not be decrypted or parsed.","type":"invalid_request_error","param":"","code":"invalid_encrypted_content"}';
const failure = errorMessage => ({role:'assistant',content:[],stopReason:'error',errorMessage});
const success = {role:'assistant',content:[{type:'text',text:'continued'}],stopReason:'stop'};

test('exact encrypted-content code and verifier diagnostics use the existing retry classifier',()=>{
  for(const message of [encryptedError,'400 {"code":"invalid_encrypted_content"}','The encrypted content for item rs_fixture could not be verified.','Encrypted content could not be decrypted or parsed.']){
    assert.equal(isRetryableAssistantError(failure(message)),true,message);
  }
});

test('ordinary 400, authentication, malformed signatures, quota and abort are not broadened',()=>{
  for(const message of ['400 invalid_request_error: unsupported parameter','401 invalid_api_key','403 access denied','400 missing required encrypted_content','400 invalid thinking signature','400 invalid_encrypted_content_suffix','insufficient_quota invalid_encrypted_content','billing quota exceeded invalid_encrypted_content']){
    assert.equal(isRetryableAssistantError(failure(message)),false,message);
  }
  assert.equal(isRetryableAssistantError({...failure(encryptedError),stopReason:'aborted'}),false);
  assert.equal(isRetryableAssistantError({...failure(encryptedError),stopReason:'stop'}),false);
});

test('earlier transport/stream retry classification remains intact',()=>{
  for(const message of ['OpenAI Responses stream ended before a terminal response event','503 service unavailable','fetch failed','Anthropic stream ended before message_stop'])assert.equal(isRetryableAssistantError(failure(message)),true,message);
});

test('bounded retry recovers once using existing callbacks and no mutation of caller history',async()=>{
  const failed=failure(encryptedError),history=Object.freeze([Object.freeze({role:'user',content:'continue this work'})]);
  let calls=0;const events=[];
  const result=await retryAssistantCall(async()=>{assert.equal(history[0].content,'continue this work');return ++calls===1?failed:success;},
    {enabled:true,maxRetries:3,baseDelayMs:1,maxAgentDelayMs:3},undefined,{
      onRetryScheduled:(attempt,max,delay,error)=>events.push(['scheduled',attempt,max,delay,error]),
      onRetryAttemptStart:()=>events.push(['starting']),onRetryFinished:(ok,n)=>events.push(['finished',ok,n]),
    });
  assert.equal(result,success);assert.equal(calls,2);assert.equal(failed.errorMessage,encryptedError);
  assert.deepEqual(events,[['scheduled',1,3,1,encryptedError],['starting'],['finished',true,1]]);
});

test('a persistently rejected encrypted item exhausts the configured budget, not an infinite loop',async()=>{
  let calls=0;const attempts=[],finished=[];
  const result=await retryAssistantCall(async()=>{calls++;return failure(encryptedError);},{enabled:true,maxRetries:2,baseDelayMs:0},undefined,{
    onRetryScheduled:n=>attempts.push(n),onRetryFinished:(...args)=>finished.push(args),
  });
  assert.equal(calls,3);assert.deepEqual(attempts,[1,2]);assert.equal(result.stopReason,'error');
  assert.deepEqual(finished,[[false,2,encryptedError]]);
});

test('disabled retry and zero budget still make exactly one call',async()=>{
  for(const policy of [undefined,{enabled:false,maxRetries:3,baseDelayMs:0},{enabled:true,maxRetries:0,baseDelayMs:0}]){
    let calls=0;const result=await retryAssistantCall(async()=>{calls++;return failure(encryptedError);},policy);
    assert.equal(calls,1);assert.equal(result.stopReason,'error');
  }
});

test('Stop can cancel the existing backoff without an extra provider request',{timeout:3000},async()=>{
  let calls=0;const controller=new AbortController(),events=[];
  const result=await retryAssistantCall(async()=>{calls++;return failure(encryptedError);},{enabled:true,maxRetries:3,baseDelayMs:2000},controller.signal,{
    onRetryScheduled:()=>controller.abort(),onRetryFinished:(ok,n)=>events.push([ok,n]),
  });
  assert.equal(calls,1);assert.equal(result.stopReason,'aborted');assert.deepEqual(events,[[false,1]]);
});

test('backoff policy retains its existing exponential progression and cap',()=>{
  assert.deepEqual([1,2,3,4].map(n=>retryDelayMs({baseDelayMs:2000,maxAgentDelayMs:6000},n)),[2000,4000,6000,6000]);
});
