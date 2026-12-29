// Offline benchmark of the actual checked-out implementation; no model or user data.
import fs from 'node:fs/promises';
import path from 'node:path';
import {transform} from 'esbuild';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const source=process.argv[2]||'src/agent/context-budget.ts';
const {code}=await transform(await fs.readFile(source,'utf8'),{loader:'ts',format:'cjs',target:'node22'});
const module={exports:{}};Function('module','exports',code)(module,module.exports);
const current=module.exports.estimateTextTokens;
function previous(text){if(!/[^\x00-\x7f]/.test(text))return Math.ceil(text.length/3);let n=0;for(const c of text)if(c.charCodeAt(0)>127)n++;return Math.ceil((text.length-n)/3+n);}
let seed=0x85e2a01b;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
for(let i=0;i<10000;i++){const text=Array.from({length:random()%130},()=>String.fromCharCode(random()&0xffff)).join('');assert.equal(previous(text),current(text));}
for(const s of ['', 'hello', '\ud800', '\udc00', 'a\ud800\udc00b','\u0000\u007f\u0080','Thai ภาษาไทย 日本語 😃🙂'])assert.equal(previous(s),current(s));
const cases=[['ASCII','Read the component as documented. '.repeat(16000)],['mixed multilingual','Read the component; 日本語とภาษาไทย และ Ελληνικά 😁 '.repeat(8000)],['emoji heavy','🔥😊🇹🇭🥰🌊'.repeat(22000)],['ASCII tail Unicode','Read a file in the project. '.repeat(20000)+'☃'],['small multilingual','aไทย日本🙂 z']];
const result=[];
for(const [scenario,text] of cases){
 assert.equal(previous(text),current(text));const trials=[],loops=text.length<100?200:1;
 for(let run=0;run<3;run++){
  const batches=[[],[]];for(let i=0;i<40;i++){previous(text);current(text);}
  for(let i=0;i<160;i++)for(const which of (i+run)%2?[1,0]:[0,1]){
   const fn=which?current:previous,start=performance.now();for(let j=0;j<loops;j++)fn(text);batches[which].push((performance.now()-start)/loops);
  }
  const stats=t=>{t.sort((a,b)=>a-b);return {medianMs:t[80],p95Ms:t[152]};};trials.push({baseline:stats(batches[0]),candidate:stats(batches[1])});
 }
 result.push({scenario,utf16Units:text.length,estimate:previous(text),trials});
}
console.log(JSON.stringify({source:path.relative(process.cwd(),path.resolve(source)),node:process.version,parityCases:10007,samplesPerTrial:160,result},null,2));
