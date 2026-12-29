import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
import {responseMeasurements,metricItems} from '../src/response-metrics.mjs';
import {NotchQuery} from '../src/notch-query.mjs';
import {runDesktopTurn,CheckpointManager} from '../vendor/notch-core/desktop-harness.js';
const step={model:'local/demo',outputTokens:18,responseMs:900,firstOutputMs:300,tokensPerSecond:30,streamed:true};
test('honest labels, distinct first/total/speed and no hardcoded values',()=>{
 const data=responseMeasurements(step),items=metricItems(data,1800);
 assert.deepEqual(items.map(x=>x.label),['local/demo','18 tokens','TTFT 300 ms','900 ms','30 tk/s']);assert.match(items[3].hint,/1.8 s/);
 assert.deepEqual(metricItems(undefined,135),[]);assert.deepEqual(metricItems({version:0},135),[]);
});
test('batch or unknown usage never guesses TTFT, rate, or token count',()=>{
 assert.deepEqual(responseMeasurements({...step,streamed:false,outputTokens:undefined}),{version:1,model:'local/demo',responseMs:900});
 assert.equal(responseMeasurements({...step,outputTokens:0}).outputTokens,0);assert.equal(responseMeasurements({...step,outputTokens:0}).tokensPerSecond,undefined);
 assert.equal(responseMeasurements({model:'bad\nname',outputTokens:-1,responseMs:Infinity}),undefined);
 assert.equal(responseMeasurements({...step,responseMs:0}).tokensPerSecond,undefined);
});
for(const kind of ['success','retry','no meta','cancel','failure'])test('query scope: '+kind,async()=>{
 const host={loadSession:async()=>({messages:[]}),saveSession:async()=>{}};
 const abortController=new AbortController();const q=new NotchQuery(host,{cwd:process.cwd(),prompt:'test',model:'local/requested',abortController},{
 runTurn:async t=>{t.onResponseStep(step);if(kind==='retry'){t.onResponseStep(undefined);t.onResponseStep({...step,model:'served/other',outputTokens:9});}
 if(kind==='no meta')t.onResponseStep(undefined); t.onText('Synthetic fixture.');
 if(kind==='cancel')abortController.abort();if(kind==='failure'||kind==='cancel')throw Error('Fixture stopped.');
 return {messages:t.messages,iterations:2,status:'completed',text:'Synthetic fixture.'};}
 });const events=[];for await(const e of q)events.push(e);const result=events.at(-1);assert.equal(result.type,'result');
 if(kind==='success'||kind==='retry'){assert.equal(result.notch_response_metrics.outputTokens,kind==='retry'?9:18);assert.equal(result.notch_response_metrics.model,kind==='retry'?'served/other':'local/demo');}
 else assert.equal(result.notch_response_metrics,undefined);
});
test('actual desktop agent loop consumes an OpenAI-compatible provider stream with usage and measured timings',async t=>{
 t.mock.method(globalThis,'fetch',async url=>{
 if(!String(url).endsWith('/chat/completions'))return new Response('',{status:404});
 const chunks=['An observable ','provider response.'].map(content=>({id:'test',model:'served/test',choices:[{index:0,delta:{content},finish_reason:null}]}));
 chunks.push({id:'test',model:'served/test',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:9,completion_tokens:7,total_tokens:16}});
 let idx=0;return new Response(new ReadableStream({async pull(ctrl){await new Promise(ok=>setTimeout(ok,30));if(idx===chunks.length){ctrl.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));ctrl.close();}else ctrl.enqueue(new TextEncoder().encode('data: '+JSON.stringify(chunks[idx++])+'\n\n'));}}),{headers:{'content-type':'text/event-stream'}});
 });const seen=[];const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'notch-metrics-'));
 const r=await runDesktopTurn({cwd,sessionId:'metric-fixture',model:'openrouter/fixture/test',apiKey:'fixture-only',messages:[{role:'user',content:'Hello'}],contextWindow:8192,accessMode:'read-only',signal:AbortSignal.timeout(15000),checkpoints:new CheckpointManager(),tools:[],onResponseStep:s=>seen.push(s),approve:async()=>false});
 assert.equal(r.text,'An observable provider response.');const m=responseMeasurements(seen.at(-1));assert.ok(m,JSON.stringify(seen));assert.equal(m.model,'served/test');assert.equal(m.outputTokens,7);assert.ok(m.firstOutputMs>0&&m.responseMs>m.firstOutputMs&&m.tokensPerSecond>0,JSON.stringify(m));
});

for(const count of [null,0,11])test('native Ollama adapter preserves served model and optional output count: '+count,async t=>{
 t.mock.method(globalThis,'fetch',async url=>{
  if(!String(url).endsWith('/api/chat'))return new Response('',{status:404});
  return new Response(JSON.stringify({model:'llama-local:served',message:{role:'assistant',content:'Batch fixture.'},done:true,done_reason:'stop',...(count!==null?{eval_count:count,prompt_eval_count:5}:{})})+'\n',{headers:{'content-type':'application/x-ndjson'}});
 });
 const seen=[],cwd=await fs.mkdtemp(path.join(os.tmpdir(),'notch-ollama-metrics-'));
 const result=await runDesktopTurn({cwd,sessionId:'metric-local',model:'ollama/requested',baseUrl:'http://127.0.0.1:11434/v1',contextWindow:8192,accessMode:'read-only',checkpoints:new CheckpointManager(),tools:[],messages:[{role:'user',content:'Hello'}],onResponseStep:s=>seen.push(s),signal:AbortSignal.timeout(15000),approve:async()=>false});
 assert.equal(result.text,'Batch fixture.');const data=responseMeasurements(seen.at(-1));assert.equal(data.model,'llama-local:served');assert.equal(data.outputTokens,count??undefined);assert.equal(data.tokensPerSecond,undefined);assert.equal(data.firstOutputMs,undefined);
});
function providerFixture(t, mode, abortController) {
 const frame=(delta,finish_reason=null)=>({id:'edge-only',model:'served/edge',choices:[{index:0,delta,finish_reason}]});
 const receipt={id:'edge-only',model:'served/edge',choices:[],usage:{prompt_tokens:18,completion_tokens:13,total_tokens:31}};
 const chunks=[frame({content:'First '}),frame({content:'second.'}),frame({},mode==='truncated'?'length':'stop')];
 if(mode==='repeated finish')chunks.push(frame({},'stop'));
 if(mode!=='missing usage')chunks.push(receipt);
 let calls=0;
 t.mock.method(globalThis,'fetch',async url=>{
  if(!String(url).endsWith('/chat/completions'))return new Response('',{status:404});
  calls++; let i=0;return new Response(new ReadableStream({
   async pull(c){await new Promise(ok=>setTimeout(ok,12));if(mode==='cancel'&&i===1){abortController.abort(new DOMException('Cancelled fixture stream','AbortError'));c.error(abortController.signal.reason);return;}
   if(mode==='broken'&&i===2){c.error(Error('Truncated network stream'));return;}
   if(i===chunks.length){c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));c.close();}else c.enqueue(new TextEncoder().encode('data: '+JSON.stringify(chunks[i++])+'\n\n'));}
  }),{headers:{'content-type':'text/event-stream'}});
 });return ()=>calls;
}
for(const mode of ['late usage','repeated finish','missing usage','truncated','broken','cancel'])test('OpenRouter stream edge case: '+mode,async t=>{
 const abortController=new AbortController(),calls=providerFixture(t,mode,abortController);
 const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'notch-edge-metrics-'));
 const saved=[];const host={loadSession:async()=>({messages:[]}),saveSession:async(_,state)=>saved.push(structuredClone(state))};
 const q=new NotchQuery(host,{cwd,prompt:'Hello',model:'openrouter/fixture/edge',permissionMode:'read-only',abortController},{
  runTurn: turn=>runDesktopTurn({...turn,apiKey:'fixture-only',tools:[],contextWindow:8192})});
 const events=[];for await(const e of q)events.push(e);
 const terminal=events.filter(e=>e.type==='result');assert.equal(terminal.length,1);assert.equal(calls(),1);
 const metrics=terminal[0].notch_response_metrics;
 if(['late usage','repeated finish'].includes(mode)){assert.equal(terminal[0].subtype,'success');assert.equal(metrics?.outputTokens,13);assert.equal(metrics?.model,'served/edge');assert.equal(saved.at(-1).messages.filter(m=>m.role==='assistant').length,1);}
 else if(mode==='missing usage'){assert.equal(metrics?.outputTokens,undefined);assert.equal(metrics?.tokensPerSecond,undefined);}
 else {assert.equal(metrics,undefined,JSON.stringify(terminal[0]));assert.equal(terminal[0].is_error,true);}
});
test('cancellation while receiving a genuine loopback HTTP response does not emit completed metrics',async t=>{
 const {createServer}=await import('node:http');
 const controller=new AbortController();
 const server=createServer((_req,res)=>{
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.write('data: '+JSON.stringify({id:'cancel',model:'served/edge',choices:[{index:0,delta:{content:'Partial'},finish_reason:null}]})+'\n\n');
   const timer=setTimeout(()=>controller.abort(new DOMException('Fixture cancelled','AbortError')),50);
   res.once('close',()=>clearTimeout(timer));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const original=globalThis.fetch;t.mock.method(globalThis,'fetch',(url,init)=>String(url).endsWith('/chat/completions')?original('http://127.0.0.1:'+server.address().port+'/chat/completions',init):Promise.resolve(new Response('',{status:404})));
 const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'notch-edge-live-'));
 const host={loadSession:async()=>({messages:[]}),saveSession:async()=>{}};
 const q=new NotchQuery(host,{cwd,prompt:'Hello',model:'openrouter/fixture/edge',permissionMode:'read-only',abortController:controller},{runTurn:turn=>runDesktopTurn({...turn,apiKey:'fixture-only',tools:[],contextWindow:8192})});
 const events=[];for await(const e of q)events.push(e);
 const terminal=events.filter(e=>e.type==='result');assert.equal(terminal.length,1);assert.equal(terminal[0].notch_response_metrics,undefined);assert.equal(terminal[0].terminal_reason,'user_interrupted');
});
import {patchProviderCancel} from '../scripts/patch-openrouter-cancel.mjs';
test('provider cancellation patch is narrow, idempotent and fails closed on drift',()=>{
 const original='    cancel(reason) {\n      reader.cancel(reason);\n    }';
 const patched=patchProviderCancel(original);assert.match(patched,/return reader.cancel\(reason\).catch/);assert.equal(patchProviderCancel(patched),patched);assert.throws(()=>patchProviderCancel('different implementation'));assert.throws(()=>patchProviderCancel(original+'\n'+original));
});
