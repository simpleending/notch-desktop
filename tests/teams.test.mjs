import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import test from 'node:test';
import {createTeams} from '../src/teams.mjs';
import {createHost} from '../src/notch-host.mjs';
import {createConnections} from '../src/model-connections.mjs';
import {modelPreload,patchModelPreload,registerModelIpc} from '../src/model-ipc.mjs';

const hardware=async()=>({availableMemory:2**33,totalMemory:2**34,availableVram:0,appleSilicon:false});
const api='http://127.0.0.1:61234/v1';

async function setup(t,runTurn) {
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'notch-desktop-team-')));
  const host=createHost(cwd,{hardware,runTurn,fetcher:async()=>Response.json({models:[]})});
  const connections=createConnections(new Map(),async()=>{},Promise.resolve(),async()=>({ok:true}));
  host.modelManager={status:async()=>({}),context:(_key,_choices,n)=>n,requestedContext:()=>undefined,
    cloudCatalog:async()=>[],connections};
  host.chooseTeamDirectory=async()=>cwd;
  await connections.add({provider:'custom',model:'local-model',baseUrl:api});
  await connections.add({provider:'anthropic',model:'claude-sonnet-4-6',apiKey:'test-only-key'});
  await host.listModels(true);
  t.after(async()=>{await host.teams.shutdown(true);await host.workspaceSearch.shutdown();await rm(cwd,{force:true,recursive:true});});
  const handlers=new Map();
  registerModelIpc({handle:(key,value)=>handlers.set(key,value)},host);
  const call=handlers.get('notch-models:teams');
  const window=()=> {
    const sender=new EventEmitter();
    const frame=sender.mainFrame={url:'notch-app://renderer/index.html'};
    return {sender,send:(action,value)=>call({sender,senderFrame:frame},action,value)};
  };
  return {host,cwd,call,window,...window()};
}

async function until(send,state){
  for(let i=0;i<300;i++){
    const task=(await send('state')).tasks[0];
    if(task?.state===state)return task;
    if(task?.state==='failed')assert.fail(task.detail);
    await wait(20);
  }
  assert.fail('Did not reach '+state);
}

test('closing to the tray pauses queued local workers before they can start and leaves cloud work alone',async t=>{
  const starts=[];
  const teams=createTeams({
    choose:async()=>process.cwd(),hardware,refresh:async()=>{},
    resolve:key=>key==='local'?{provider:'__custom__',model:'test',baseUrl:api}:{provider:'anthropic',model:'test'},
    prepare:(spec,signal)=>new Promise((_,reject)=>{
      starts.push(spec.provider);
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    }),
  });
  t.after(()=>teams.shutdown(true));
  const sender=new EventEmitter();
  const send=(action,value)=>teams.command(sender,action,value);
  await send('open',{parallel:2});
  for(const model of ['local','local','local','remote']){
    await send('add',{task:{model,prompt:'Check',allowCloud:model==='remote'}});
  }
  assert.deepEqual(starts,['__custom__','anthropic']);
  await teams.shutdown(false);
  assert.deepEqual((await send('state')).tasks.map(t=>t.state),['paused','paused','paused','running']);
  assert.deepEqual(starts,['__custom__','anthropic']);
  assert.equal(teams.busy(),false);
  await send('control',{id:2,verb:'resume'});
  assert.deepEqual(starts,['__custom__','anthropic','__custom__']);
});

test('Teams IPC requires the main frame, a native folder selection and its owning window',async t=>{
  const {host,cwd,call,window,send,sender}=await setup(t);
  assert.throws(()=>call({sender,senderFrame:{url:sender.mainFrame.url}},'state'),/primary/);
  assert.equal(await send('state'),null);
  await assert.rejects(send('open',{cwd:'C:/project-from-renderer'}));
  assert.equal((await send('open',{parallel:2})).cwd,cwd);
  await assert.rejects(send('open',{}),/Finish/);
  assert.equal(await window().send('state'),null);
  await assert.rejects(send('add',{task:{model:'custom/unlisted',prompt:'Hello'}}),/unavailable/);
  await assert.rejects(send('add',{task:{model:'anthropic/claude-sonnet-4-6',prompt:'Hello'}}),/cloud/);
  const snap=await send('add',{task:{model:'custom/local-model',prompt:'Check',plan:'Inspect'}});
  assert.equal(snap.tasks[0].state,'plan-ready');
  assert.doesNotMatch(JSON.stringify(snap),/test-only-key|not-needed/);
  sender.emit('destroyed');
  assert.equal(await send('state'),null);
  host.chooseTeamDirectory=async()=>undefined;
  assert.equal(await send('open',{}),null);
  assert.equal(sender.listenerCount('destroyed'),0);
  const legacy=modelPreload.split('\n').filter(line=>!/^\s+(teams|connection):/.test(line)).join('\n');
  const patched=patchModelPreload(legacy);
  for(const key of ['teams','connection'])assert.equal(patched.split('notch-models:'+key+"'").length,2);
  assert.equal(patchModelPreload(patched),patched);
});

test('a direct API turn uses its connection and skips managed local model preparation',async t=>{
  let seen;
  const {host,cwd}=await setup(t,async turn=>{
    seen=turn;
    return {messages:turn.messages,text:'OK',status:'completed'};
  });
  for await(const event of host.query({cwd,model:'anthropic/claude-sonnet-4-6',prompt:'Hello'})) {
    assert.doesNotMatch(JSON.stringify(event),/test-only-key/);
  }
  assert.equal(seen.model,'anthropic/claude-sonnet-4-6');
  assert.equal(seen.apiKey,'test-only-key');
  assert.equal(seen.prepareLocalModel,undefined);
  assert.equal(new URL(seen.baseUrl).hostname,'api.anthropic.com');
  assert.equal(host.getDefaultModel(),undefined);
});

test('desktop plan approval keeps the project out of the planning request and executes on the local route',async t=>{
  const {send,cwd}=await setup(t);
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    requests.push({url:String(url),body:JSON.parse(init.body)});
    if(String(url).startsWith('https://api.anthropic.com/'))return Response.json({
      id:'msg_fixture',role:'assistant',type:'message',model:'claude-sonnet-4-6',content:[{type:'text',text:'Draft a short response.'}],
      stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:20,output_tokens:5}});
    const data={id:'test',choices:[{index:0,delta:{content:'LOCAL_OK'},finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  });
  await send('open',{});
  await send('add',{task:{model:'custom/local-model',planner:'anthropic/claude-sonnet-4-6',allowCloud:true,prompt:'Say hello'}});
  const plan=await until(send,'plan-ready');
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'https://api.anthropic.com/v1/messages');
  assert(!JSON.stringify(requests[0]).includes(path.basename(cwd)));
  assert(!requests[0].body.tools?.length);
  assert.equal(plan.calls,1);
  await send('control',{verb:'approve',id:plan.id,text:'Give the short greeting.'});
  const result=await until(send,'completed');
  assert.equal(result.output,'LOCAL_OK');
  assert.equal(result.local,true);
  assert.equal(result.calls,1);
  assert.equal(requests[1].url,api+'/chat/completions');
  assert.match(JSON.stringify(requests[1].body),/Give the short greeting/);
  assert.doesNotMatch(JSON.stringify(result),/test-only-key|not-needed/);
  assert.equal(await send('close'),null);
});

test('local Chat Completions sends one request for repeated reads without changing the desktop history',async t=>{
  const {runDesktopTurn,CheckpointManager}=await import('../vendor/notch-core/desktop-harness.js');
  const cwd=await mkdtemp(path.join(os.tmpdir(),'notch-local-history-'));
  t.after(()=>rm(cwd,{force:true,recursive:true}));
  const messages=[{role:'user',content:'Keep my original request.'}];
  for(let i=0;i<6;i++){
    const toolCallId='read-'+i;
    messages.push({role:'user',content:'Check '+i},
      {role:'assistant',content:[{type:'tool-call',toolName:'read',toolCallId,input:{path:'quote.js'}}]},
      {role:'tool',content:[{type:'tool-result',toolName:'read',toolCallId,output:{type:'json',
        value:{content:'QUOTE_RECEIPT '+'payload '.repeat(635),isError:false}}}]});
  }
  messages.push({role:'user',content:'Finish here.'});
  const before=JSON.stringify(messages);
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(String(url),api+'/chat/completions');
    const body=JSON.parse(init.body);
    requests.push(body);
    if(!body.stream)return Response.json({error:{message:'Unexpected summary'}},{status:400});
    return new Response('data: {"id":"test","choices":[{"index":0,"delta":{"content":"READY"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      {headers:{'Content-Type':'text/event-stream'}});
  });
  const result=await runDesktopTurn({cwd,sessionId:'desktop-projection',model:'custom/Nimbus-4B',baseUrl:api,apiKey:'not-needed',
    messages,contextWindow:8192,accessMode:'read-only',checkpoints:new CheckpointManager(),signal:AbortSignal.timeout(15000),
    tools:['Read'],approve:async()=>false});
  assert.equal(result.text,'READY');
  assert.equal(requests.length,1);
  const wire=JSON.stringify(requests[0].messages);
  assert.equal(wire.match(/QUOTE_RECEIPT/g)?.length,1);
  assert.match(wire,/Keep my original request/);
  assert.match(wire,/Finish here/);
  assert.equal(JSON.stringify(messages),before);
});

test('Stop prevents a nested local generation from starting inside an active turn',async t=>{
  const {withLocalInference}=await import('../vendor/notch-core/desktop-harness.js');
  const run=t.mock.fn(async()=>{});
  await withLocalInference(async()=>{
    await assert.rejects(withLocalInference(run,AbortSignal.abort()),{name:'AbortError'});
  });
  assert.equal(run.mock.callCount(),0);
});
