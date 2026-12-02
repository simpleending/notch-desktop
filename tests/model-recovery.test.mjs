import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createModelManager} from '../src/model-manager.mjs';
import {createHost} from '../src/notch-host.mjs';

for(const provider of ['colibri','strata'])for(const action of ['setup','install']){
 test(`${provider} ${action}: late cancellation stays cancelled and a retry can complete`,async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'notch-engine-cancel-'));
  let finish,started;
  const ready=new Promise(resolve=>started=resolve),operation=async()=>{started();await new Promise(resolve=>finish=resolve);};
  const engine=provider==='colibri'?{prepareColibri:operation,installColibri:operation,stopColibri:async()=>{}}:{prepareStrata:operation,installStrata:operation};
  const manager=createModelManager(directory,{[provider]:engine,hardware:async()=>({})});
  const settle=async()=>{for(let n=0;n<100;n++){const {job}=await manager.status();if(job.state!=='running')return job;await new Promise(resolve=>setImmediate(resolve));}throw Error('Model job stuck running');};
  try{
   await manager[provider](action,'coder');await ready;
   await manager.cancelInstall();finish();
   assert.equal((await settle()).state,'cancelled');
   finish=undefined;await manager[provider](action,'coder');
   while(!finish)await new Promise(resolve=>setImmediate(resolve));
   finish();assert.equal((await settle()).state,'complete');
  }finally{finish?.();await fs.rm(directory,{recursive:true,force:true});}
 });
}


test('quit aborts and joins model download cleanup without canceling it on a tray hide',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'notch-download-quit-'));
 t.mock.method(os,'homedir',()=>directory);
 let finish,signal;
 const gate=new Promise(resolve=>finish=resolve),manager=createModelManager(directory,{
  recommend:async()=>({models:[{repo:'lab/fixture',bytes:1024}]}),
  install:async(_repo,_runner,options)=>{signal=options.signal;await gate;},
 });
 const runtime={withLocalInference:async fn=>fn(),colibriStatus:async()=>({running:false}),strataStatus:async()=>({running:false}),loadedMlxModel:()=>undefined};
 const host=createHost(directory,{runtime,fetcher:async()=>Response.json({models:[]})});host.modelManager=manager;
 let quitting;
 try{
  await manager.startInstall('lab/fixture','ollama');
  await host.shutdownLocalModels(false);assert.equal(signal.aborted,false,'A tray hide may keep the file download running.');
  let quitFinished=false;quitting=host.shutdownLocalModels().then(()=>{quitFinished=true;});
  assert.equal(signal.aborted,true,'Confirmed quit must abort the model download.');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(quitFinished,false,'Quit must wait for owned download cleanup.');
  await assert.rejects(manager.startInstall('lab/fixture','ollama'),/closing/);
  await assert.rejects(manager.colibri('setup'),/closing/);
  await assert.rejects(manager.strata('setup'),/closing/);
  finish();await quitting;assert.equal((await manager.status()).job.state,'cancelled');
 }finally{finish();await quitting;await host.workspaceSearch.shutdown();await fs.rm(directory,{recursive:true,force:true});}
});

test('a request still checking model metadata cannot start a download after quit',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'notch-pending-download-quit-'));
 let begin,finish,starts=0;
 const checking=new Promise(resolve=>begin=resolve),gate=new Promise(resolve=>finish=resolve);
 const manager=createModelManager(directory,{recommend:async()=>{begin();await gate;return {models:[{repo:'lab/fixture',bytes:1024}]};},install:async()=>{starts++;}});
 let installing;
 try{
  installing=manager.startInstall('lab/fixture','ollama');await checking;
  await manager.shutdown?.();finish();
  await assert.rejects(installing,/closing/);
  assert.equal(starts,0);
 }finally{finish();await installing?.catch(()=>{});await fs.rm(directory,{recursive:true,force:true});}
});
