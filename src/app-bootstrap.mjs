import { app, session, ipcMain, safeStorage, shell, dialog,Notification,BrowserWindow,Tray,Menu } from 'electron';
import { createAutomationBackground, revealAutomation } from './automation-background.mjs';
import path from 'node:path';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { migrateBrandDatabase } from './brand-migration.mjs';
import { createHost } from './notch-host.mjs';
import { createWebResearch } from './web-research.mjs';
import { createModelManager } from './model-manager.mjs';
import { registerModelIpc } from './model-ipc.mjs';
import { createStartupDiscovery } from './startup-discovery.mjs';
import { createLocalVoice } from './local-voice.mjs';
import { createLocalLiveVoice } from './local-live-voice.mjs';
import { createAppUpdater } from './app-updater.mjs';
import { createPhoneCompanion } from './phone-companion.mjs';
import { createGitHubAuth } from './github-auth.mjs';
import { createOriginGit } from './origin-git.mjs';
import { originGitEnv } from '@freesyntax/notch-cli/dist/origin-auth.js';
import { createRequire } from 'node:module';
import { managedOllama, setManagedOllamaLauncher, withLocalInference, withManagedOllamaStart } from '../vendor/notch-core/desktop-harness.js';
import { createQuietOllama } from './quiet-ollama.mjs';
app.setName('notch');
const requestedProfile = app.commandLine.getSwitchValue('user-data-dir');
const stableDataDirectory = 'com.freesyntax.notch.desktop';
let dataDirectoryName = stableDataDirectory;
if (process.platform === 'win32') {
  const product = JSON.parse(readFileSync(path.join(process.resourcesPath, 'product.json'), 'utf8'));
  if (!requestedProfile) {
    const expected = product.channel === 'preview' ? `${stableDataDirectory}.preview` : stableDataDirectory;
    if (product.dataDirectoryName !== expected || product.appId !== expected) throw new Error('Invalid packaged Windows profile namespace.');
    dataDirectoryName = product.dataDirectoryName;
  }
  app.setAppUserModelId(product.appId);
}
globalThis.__notchDiscovery = createStartupDiscovery();
app.setPath('userData', requestedProfile ? path.resolve(requestedProfile) : path.join(app.getPath('appData'), dataDirectoryName));
globalThis.__notchProfileOverride = requestedProfile ? { directory: app.getPath('userData'), existed: existsSync(path.join(app.getPath('userData'), 'main.sqlite')) } : null;
globalThis.__notchHost = createHost(app.getPath('userData'));
const automationBackground = createAutomationBackground({app,BrowserWindow,Tray,Menu,directory:app.getPath('userData'),onHide:()=>globalThis.__notchHost.shutdownLocalModels(false)});
globalThis.__notchHost.automationBackground = automationBackground;
void app.whenReady().then(()=>automationBackground.start()).catch(error=>console.error('Background automations:',error.message));
globalThis.__notchHost.automations.setNotifier(({title,body,sessionId})=>{
  if((process.platform==='win32'&&requestedProfile)||!Notification.isSupported())return;
  const notice=new Notification({title,body});notice.on('click',()=>{void revealAutomation(BrowserWindow,sessionId).catch(error=>console.error('Open automation:',error.message));});notice.show();
});
if(process.platform==='win32')setManagedOllamaLauncher(()=>{throw Error('The hidden local runtime is not ready. Retry loading the model.');});
globalThis.__notchHost.runtimeReady = (async()=>{
  const start=()=>managedOllama('0.40.3',globalThis.__notchDiscovery.signal,false);
  if(process.platform==='win32'){
    const quiet=await createQuietOllama();
    setManagedOllamaLauncher(quiet.launch);
    await quiet.migrate({withLocalInference,withManagedOllamaStart,start:()=>managedOllama('0.40.3',undefined,false),signal:globalThis.__notchDiscovery.signal});
  }
  await start();
})().catch(error=>console.error('Local runtime startup:',error.message));
globalThis.__notchHost.voice = createLocalVoice(app.getPath('userData'),{getKey:async provider=>(await globalThis.__notchHost.modelManager?.key(provider))||process.env.OPENROUTER_API_KEY});
globalThis.__notchHost.createLiveVoice = createLocalLiveVoice;
app.on('will-quit', () => { void globalThis.__notchHost.voice.shutdown(); });
app.on('will-quit', () => { void globalThis.__notchHost.workspaceSearch.shutdown(); });
const databasePath = path.join(app.getPath('userData'), 'main.sqlite');
if (existsSync(databasePath)) { const database = new DatabaseSync(databasePath); try { migrateBrandDatabase(database); } finally { database.close(); } }
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['*://disabled.notch.invalid/*'] }, (_details, callback) => callback({ cancel: true })));
app.whenReady().then(() => {
  const {autoUpdater}=createRequire(import.meta.url)('../vendor/notch-updater/index.cjs');
  globalThis.__notchHost.updates=createAppUpdater({app,updater:autoUpdater,directory:app.getPath('userData'),profileOverride:!!requestedProfile});
  globalThis.__notchHost.modelManager = createModelManager(app.getPath('userData'), { safeStorage, chooseModelDirectory:async()=>{const result=await dialog.showOpenDialog({title:'Choose Strata model folder',properties:['openDirectory','createDirectory']});return result.canceled?null:result.filePaths[0];} });
  globalThis.__notchHost.webResearch = createWebResearch(app.getPath('userData'), { safeStorage, signal: globalThis.__notchDiscovery.signal });
  globalThis.__notchHost.github = createGitHubAuth({
    directory: app.getPath('userData'),
    openExternal: url => shell.openExternal(url),
    pickDirectory: async purpose => {
      const result = await dialog.showOpenDialog({ title: purpose === 'local' ? 'Open a local repository' : 'Choose a folder for the clone', properties: purpose === 'local' ? ['openDirectory'] : ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    },
  });
  let originGitConfigured = false, previousOriginEnv;
  const refreshOriginGit = signedIn => {
    if (signedIn === originGitConfigured) return;
    if (signedIn) {
      const configured = originGitEnv(process.env);
      previousOriginEnv = new Map(Object.keys(configured).filter(key => configured[key] !== process.env[key]).map(key => [key, process.env[key]]));
      Object.assign(process.env, configured);
    } else if (previousOriginEnv) for (const [key, value] of previousOriginEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    originGitConfigured = signedIn;
  };
  globalThis.__notchHost.origin = createOriginGit({
    directory: app.getPath('userData'),
      onAuthChange: refreshOriginGit,
    pickDirectory: async () => {
      const result = await dialog.showOpenDialog({ title: 'Choose a folder for the clone', properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    },
  });
  app.on('will-quit', () => globalThis.__notchHost.origin?.close());
  void globalThis.__notchHost.origin.status().catch(() => {});
  globalThis.__notchHost.chooseTeamDirectory=async()=>{
    const selection=await dialog.showOpenDialog({title:'Choose a local project for your team',properties:['openDirectory']});
    return selection.canceled?undefined:selection.filePaths[0];
  };
  registerModelIpc(ipcMain,globalThis.__notchHost);
  const enginePoll=setInterval(()=>{void globalThis.__notchHost.modelManager.checkEngineUpdates().catch(()=>{});},24*60*60*1000);enginePoll.unref();
  void globalThis.__notchHost.modelManager.checkEngineUpdates().catch(()=>{});
  app.on('will-quit',()=>clearInterval(enginePoll));
  void globalThis.__notchHost.phone.start();
});
app.on('browser-window-created',(_event,window)=>{
  for(const event of ['query-session-end','session-end'])window.on(event,()=>globalThis.__notchHost.updates?.deferForShutdown());
});
app.on('will-quit',()=>globalThis.__notchHost.updates?.close());
app.on('will-quit', () => { void globalThis.__notchHost.phone?.close(); });
globalThis.__notchHost.phone = createPhoneCompanion(app.getPath('userData'), { host: globalThis.__notchHost, safeStorage });
globalThis.__notchHost.listModels().catch(() => {});
try { await import('../../out/main/index.js'); }
catch (error) {
  const message = String(error.stack || error).slice(0, 32000);
  writeFileSync(path.join(app.getPath('userData'), 'startup-error.log'), message, { mode: 0o600 });
  console.error(message); app.exit(1);
}
