// Run with node scripts/benchmark-local-context.mjs from either checkout.
import {build} from 'esbuild';
import {existsSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';

const source = (existsSync('vendor/notch-cli/src') ? 'vendor/notch-cli/' : '')+'src/agent/compression.ts';
const {outputFiles} = await build({entryPoints:[source],format:'cjs',bundle:true,write:false,platform:'node',packages:'external'});
const module = {exports:{}};
const require = createRequire(path.resolve(source));
// Only load the checked-out local TypeScript module. No provider or network.
Function('require','module','exports',outputFiles[0].text)(require,module,module.exports);
const {estimateTokens,planLocalHistory} = module.exports;
const samples = 300, results=[];
for(const [scenario,n,size] of [['short',0,0],['repeated',5,5000],['distinct',8,3200],['large',40,6000]]) {
  const messages=[{role:'user',content:'Keep this decision'}];
  for(let i=0;i<n;i++){
    const id='read-'+i;
    messages.push({role:'user',content:'Check '+i},
      {role:'assistant',content:[{type:'tool-call',toolName:'read',toolCallId:id,input:{path:'cart.js'}}]},
      {role:'tool',content:[{type:'tool-result',toolName:'read',toolCallId:id,
        output:{type:'json',value:{content:(scenario==='distinct'?id:'')+'x'.repeat(size),isError:false}}}]});
  }
  messages.push({role:'user',content:'Continue'});
  const limit=scenario==='large'?24000:4000;
  const before=estimateTokens(messages);
  const run=()=>{
    const plan=planLocalHistory(messages,limit);
    return 'request' in plan ? plan.request ?? messages : undefined;
  };
  const projected=run();
  assert.ok(projected);
  const after=estimateTokens(projected);
  assert.ok(after<=limit);
  assert.equal(projected.length,messages.length);
  assert.equal(projected.at(-1),messages.at(-1));
  const measure=fn=>{
    for(let i=0;i<35;i++)fn();
    const times=[];
    for(let i=0;i<samples;i++){
      const start=performance.now();
      fn();
      times.push(performance.now()-start);
    }
    times.sort((a,b)=>a-b);
    return [0.5,0.95].map(p=>+times[Math.floor(samples*p)].toFixed(4));
  };
  const oldEstimate=()=>{
    const text=messages.map(m=>JSON.stringify(m)).join('\n');
    let nonAscii=0;
    for(const char of text)if(char.charCodeAt(0)>127)nonAscii++;
    return Math.ceil((text.length-nonAscii)/3+nonAscii);
  };
  assert.equal(before,oldEstimate());
  results.push({scenario,before,after,oldEstimateMs:measure(oldEstimate),estimateAndProjectMs:measure(run)});
}
console.log(JSON.stringify({source,node:process.version,samples,statistic:['median','p95'],results},null,2));
