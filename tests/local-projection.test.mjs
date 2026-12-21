import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runDesktopTurn } from '../vendor/notch-core/desktop-harness.js';

test('local duplicate reads fit 8K before growing context or asking for an extra summary', async t => {
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'notch-projection-'));
  const requests=[];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const body=JSON.parse(init.body);
    requests.push(body);
    const frame={message:{role:'assistant',content:'DONE'},done:true,done_reason:'stop',prompt_eval_count:2400,eval_count:1};
    return body.stream ? new Response(JSON.stringify(frame)+'\n') : Response.json(frame);
  });
  const messages=[{role:'user',content:'Preserve DECISION.'}];
  for(let i=0;i<18;i++) {
    const id='r'+i;
    messages.push({role:'user',content:'Check '+i},
      {role:'assistant',content:[{type:'tool-call',toolName:'read',toolCallId:id,input:{path:'cart.js'}}]},
      {role:'tool',content:[{type:'tool-result',toolName:'read',toolCallId:id,output:{type:'json',value:{content:'CART_RECEIPT '+'payload '.repeat(615)}}}]});
  }
  messages.push({role:'user',content:'Continue CURRENT.'});
  const before=JSON.stringify(messages);
  const result=await runDesktopTurn({
    cwd,sessionId:'small-window',model:'ollama/fixture',baseUrl:'http://127.0.0.1:18888',
    contextWindow:8192,nativeContextWindow:16384,availableContextWindows:[8192,16384],automaticContext:true,
    maxOutputTokens:2048,tools:['Read','Write','Bash'],messages,accessMode:'read-only',signal:AbortSignal.timeout(15000),
    checkpoints:{commit:async()=>{}},approve:async()=>false,onCompact:()=>assert.fail('Unnecessary summary'),
  });
  assert.equal(requests.length,1);
  assert.equal(requests[0].options.num_ctx,8192);
  assert.deepEqual(requests[0].tools.map(t => t.function.name), ['read', 'notch_tool_error']);
  const wire=JSON.stringify(requests[0].messages);
  assert.match(wire,/DECISION/);
  assert.match(wire,/CURRENT/);
  assert.equal(wire.match(/CART_RECEIPT/g)?.length,1);
  assert.equal(JSON.stringify(result.messages.slice(0,messages.length)),before);
});
