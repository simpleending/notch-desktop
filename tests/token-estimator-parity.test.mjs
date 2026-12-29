import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {transform} from 'esbuild';
const old=text=>{if(!/[^\x00-\x7f]/.test(text))return Math.ceil(text.length/3);let n=0;for(const c of text)if(c.charCodeAt(0)>127)n++;return Math.ceil((text.length-n)/3+n);};
test('fast token estimator preserves exact counts for UTF-16, malformed surrogates and framing',async()=>{
 const source=await fs.readFile(new URL('../vendor/notch-cli/src/agent/context-budget.ts',import.meta.url),'utf8');
 const result=await transform(source,{format:'cjs',loader:'ts'});
 const module={exports:{}};Function('module','exports',result.code)(module,module.exports);
 const built=await fs.readFile(new URL('../vendor/notch-core/desktop-harness.js',import.meta.url),'utf8');
 const fn=built.match(/function estimateTextTokens\(text2\) \{[\s\S]*?\n\}/)?.[0];assert.ok(fn);
 const fromBundle=Function(fn+';return estimateTextTokens;')();
 const samples=['','ASCII','\ud800','\udc00','a\ud800\udc00b','\u0000\u007f\u0080','日本語 ไทย Ελληνικά 😃🙂'];
 let seed=123;
 const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed};
 for(let i=0;i<10000;i++)samples.push(Array.from({length:random()%120},()=>String.fromCharCode(random()&65535)).join(''));
 for(const text of samples){
  assert.equal(module.exports.estimateTextTokens(text),old(text));
  assert.equal(fromBundle(text),old(text));
 }
});
