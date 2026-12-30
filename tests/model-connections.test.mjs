import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConnections } from '../src/model-connections.mjs';
import { createModelManager } from '../src/model-manager.mjs';

test('direct model connections keep each key bound to a validated provider and reject a silent endpoint change',async()=>{
  const keys=new Map();let seen,fail=false;
  const db=createConnections(keys,async()=>{if(fail)throw Error('disk full');},Promise.resolve(),async spec=>{
    seen=spec; return {ok:spec.model!=='missing'};
  });
  const args={provider:'custom',model:'Nimbus-4B',baseUrl:'http://127.0.0.1:48673/v1/'};
  await db.add(args);
  assert.equal(seen.apiKey,'');
  assert.equal(db.get('custom/Nimbus-4B').apiKey,'not-needed');
  await assert.rejects(db.add({...args,baseUrl:'http://insecure.example/v1'}));
  await assert.rejects(db.add({...args,baseUrl:'https://another.example/v1'}),/Remove/);
  await assert.rejects(db.add({...args,provider:'openai',apiKey:'sample-only'}),/custom/);
  await assert.rejects(db.add({provider:'anthropic',model:'missing',apiKey:'sample-only'}));
  for(const provider of ['openai','google','anthropic'])await db.add({provider,model:'demo-model',apiKey:'sample-only-'+provider});
  const rows=db.rows((_,__,n)=>n);
  assert.equal(rows.length,4);assert.equal(rows.filter(r=>r.local).length,1);
  assert.doesNotMatch(JSON.stringify(rows),/sample-only|apiKey/);
  assert.equal(db.get('google/demo-model').apiKey,'sample-only-google');
  fail=true;
  await assert.rejects(db.remove('google/demo-model'));
  assert.equal(db.get('google/demo-model').apiKey,'sample-only-google');
  fail=false;
  await db.remove('google/demo-model');
  assert.throws(()=>db.get('google/demo-model'));
});

test('stores model and endpoint secrets through desktop encryption only and reloads them', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'notch-profiles-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  let decrypts=0;
  const options={safeStorage:{isAsyncEncryptionAvailable:async()=>true,getSelectedStorageBackend:()=> 'test',
    encryptStringAsync:async s=>Buffer.from('fixture:'+s),
    decryptStringAsync:async b=>{decrypts++;return {result:b.toString().slice(8)};}},
    validateConnection:async()=>({ok:true})};
  const a=createModelManager(dir,options);
  const input={provider:'anthropic',model:'claude-fixture',apiKey:'fixture-only-secret'};
  await a.connections.add(input);
  const raw=await readFile(path.join(dir,'provider-keys.encrypted.json'),'utf8');
  assert(!raw.includes(input.apiKey));
  const b=createModelManager(dir,options);
  assert(!JSON.stringify(await b.status()).includes(input.apiKey));
  assert.equal(b.connections.get('anthropic/claude-fixture').apiKey,input.apiKey);
  assert.equal(decrypts,1);
});
