import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { isConnection } from './model-connections.mjs';
import { createTeams } from './teams.mjs';
import { NotchQuery } from './notch-query.mjs';
import { createWorkspaceSearch } from './workspace-search.mjs';
import { detectLocalHardware, runDesktopTurn, CheckpointManager, parseByokRef } from '../vendor/notch-core/desktop-harness.js';
import { localContextProfile, dedicatedResidentVram } from './model-policy.mjs';
import { desktopInstructionsForContext } from './context-prompts.mjs';
import { createLocalModelLifecycle, localRuntime } from './local-model-lifecycle.mjs';
import { validateLocalPlugin } from './plugin-validation.mjs';
import { createRemoteWorkspace } from './remote-workspace.mjs';
import { createAutomations } from './automations.mjs';
import { createRuntimeMaintenance } from './runtime-maintenance.mjs';
import { createKnowledge } from './knowledge.mjs';

const managed = key => !isConnection(key) && !key?.startsWith('openrouter/');
const localIdentity = Object.freeze({ status: 'signed-in', mode: 'local', user: { id: 'local-notch', name: 'Local workspace', nickname: 'Local workspace', email: null }, error: null, loginUrl: null });
async function localWorkspace(cwd) {
  try { return await fs.realpath(cwd); }
  catch (error) {
    const folder = path.resolve(cwd);
    // Windows may clear an app-owned scratch workspace between launches.
    if (error.code !== 'ENOENT' || path.dirname(folder) !== path.resolve(os.tmpdir()) || !/^notch-workbench-[\w-]+$/.test(path.basename(folder))) throw error;
    await fs.mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
    return fs.realpath(folder);
  }
}
function sessionFile(directory, id) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid Notch session ID.');
  return path.join(directory, `${id}.json`);
}
export function createHost(dataDirectory, { hardware: detectHardware = detectLocalHardware, fetcher = fetch, runTurn = runDesktopTurn, runtime = localRuntime } = {}) {
  const sessions = path.join(dataDirectory, 'notch-sessions');
  let models = [], fetchedAt = 0, pending, defaultModel, discoveryWarning;
  let modelRevision=0,cachedRevision=0;
  let endpoints = new Map(), profiles = new Map(), unverifiedModels = new Set();
  const queries = new Map();
  const rewinding = new Set();
  let lifecycle;
  let localShutdown,permanentShutdown=false,modelDownloadsClosed;
  function stopModelDownloads() {
    if(host.modelManager?.shutdown)modelDownloadsClosed??=Promise.allSettled([host.modelManager.shutdown()]);
    return modelDownloadsClosed;
  }
  const assertModelVerified=key=>{if(unverifiedModels.has(key))throw new Error('Could not verify the local model. Start Ollama or refresh to retry.');};
  const host = {
    knowledge: createKnowledge(dataDirectory),
    remoteWorkspace: (target, signal) => createRemoteWorkspace(host.remoteSsh, target, signal),
    workspaceSearch: createWorkspaceSearch(),
    identity: localIdentity,
    validatePlugin: validateLocalPlugin,
    assertTurnAvailable(id) { if (rewinding.has(id)) throw new Error('Finish undo before starting another turn.'); if(lifecycle.busy&&managed(queries.get(id)?.model))throw Error('Wait for the local model to finish loading or ejecting.'); },
    getCachedModels: () => models,
    getDefaultModel: () => defaultModel,
    getModelDiscoveryWarning: () => discoveryWarning,
    getQueueStatus: () => [...queries.values()].filter(query => query.queueMessage).map(query => ({ sessionId: query.id, message: query.queueMessage })),
    localModelBusy: () => lifecycle.busy,
    async localModelChange(action,key) { return lifecycle.change(action,key); },
    shutdownLocalModels(permanent=true) {
      if(permanent&&!permanentShutdown){permanentShutdown=true;host.automations.shutdown();stopModelDownloads();}
      if(localShutdown)return localShutdown;
      localShutdown=(async()=>{
        try {
          await host.runtimeReady?.catch(()=>{});
          const failures=[];
          let finalPass;
          do {
            // A confirmed quit can arrive while close-to-tray is still releasing models.
            // Finish that pass, then close cloud queries and permanently seal the lifecycle.
            finalPass=permanentShutdown;
            const downloads=finalPass?stopModelDownloads():undefined;
            await host.teams.shutdown(finalPass);
            const queriesClosed=await Promise.allSettled([...queries.values()].filter(query=>finalPass||managed(query.model)).map(query=>query.close()));
            const released=await Promise.allSettled([lifecycle.releaseAll(finalPass),host.voice?.shutdown()]);
            if(downloads)released.push(...await downloads);
            failures.push(...[...queriesClosed,...released].filter(row=>row.status==='rejected').map(row=>row.reason));
          } while(!finalPass&&permanentShutdown);
          if(failures.length)throw new AggregateError(failures,'Local model shutdown did not complete.');
        } finally {if(!permanentShutdown)localShutdown=undefined;}
      })();
      return localShutdown;
    },
    async mountedOllamaKeys() { return [...new Set((await lifecycle.mountedOllama()).map(row=>row.key))]; },
    resolveModelChoice(model) {
      const chosen = !model || model === 'auto' ? defaultModel : model;
      if (!chosen || !models.some(row => row.key === chosen && row.enabled)) throw new Error('The selected model is unavailable or does not fit current memory. Choose a model in the composer.');
      return chosen;
    },
    async listModels(force = false) {
      if (host.modelManager) await host.modelManager.status();
      if (!force && cachedRevision===modelRevision && Date.now() - fetchedAt < 30000) {
        for (const row of models) {
          const key = row.key==='auto' ? defaultModel : row.key;
          row.defaultContextWindow=host.modelManager?.context(key,row.availableContextWindows,row.recommendedContextWindow || row.defaultContextWindow) || row.defaultContextWindow;
          row.requestedContextWindow=host.modelManager?.requestedContext(key);
          if (profiles.has(key)) profiles.get(key).contextWindow=row.defaultContextWindow;
        }
        return models;
      }
      if (pending) { const rows=await pending;return cachedRevision===modelRevision?rows:host.listModels(true); }
      pending = (async () => {
        const revision=modelRevision;
        await host.runtimeReady;
        const roots=['http://127.0.0.1:11436','http://127.0.0.1:11434'];
        const results = await Promise.allSettled(roots.map(async root => {
          const [response,running] = await Promise.all([
            fetcher(`${root}/api/tags`, { signal: AbortSignal.timeout(1500) }),
            fetcher(`${root}/api/ps`, { signal: AbortSignal.timeout(1500) }).then(response=>response.ok?response.json():{models:[]}).catch(()=>({models:[]})),
          ]);
          if (!response.ok) throw new Error(`Ollama unavailable (${response.status}).`);
          const data = await response.json();
          if(!Array.isArray(data.models))throw new Error('Invalid Ollama model inventory.');
          return { root, rows: data.models, mounted: Array.isArray(running.models)?running.models:[] };
        }));
        const failed=new Set(roots.filter((_root,index)=>results[index].status==='rejected'));
        const retained=models.filter(row=>row.key!=='auto'&&row.provider==='ollama'&&failed.has(endpoints.get(row.key)?.replace(/\/v1$/,'')));
        const unique=new Map(),nextEndpoints=new Map(),nextProfiles=new Map(),unverified=new Set(),hardware=await detectHardware(force);
        for (const result of results) {
          if (result.status !== 'fulfilled') continue;
          for (const row of result.value.rows) {
            if (typeof row.name !== 'string' || !row.name) continue;
            const key = `ollama/${row.name}`;
            if (unique.has(key)) continue;
            const size = typeof row.size === 'number' && row.size > 0 ? row.size : Infinity;
            let metadata = {};
            try { const response = await fetcher(`${result.value.root}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: row.name }), signal: AbortSignal.timeout(3000) }); if (response.ok) metadata = await response.json(); } catch { /* Unverified models remain visible but cannot run tools. */ }
            const mounted = result.value.mounted.find(model=>model.name===row.name && (!row.digest || model.digest===row.digest));
            const reclaimable=results.flatMap(result=>result.status==='fulfilled'?result.value.mounted:[]).filter(model=>model!==mounted);
            const fit = localContextProfile(size,{...hardware,
              availableMemory:Math.min(hardware.totalMemory,hardware.availableMemory+reclaimable.reduce((sum,model)=>sum+Math.max(0,(model.size||0)-dedicatedResidentVram(model,hardware)),0)),
              availableVram:hardware.availableVram+reclaimable.reduce((sum,model)=>sum+dedicatedResidentVram(model,hardware),0)},metadata,mounted);
            const contextWindow = host.modelManager?.context(key,fit.choices,fit.contextWindow) || fit.contextWindow;
            const maxOutputTokens = Math.min(16384, Math.floor(contextWindow / 4));
            nextProfiles.set(key, { ...fit, contextWindow, maxOutputTokens });
            nextEndpoints.set(key, `${result.value.root}/v1`);
            const label = row.name.startsWith('notch-hf-') ? metadata.model_info?.['general.name'] : undefined;
            unique.set(key, { key, displayName: typeof label === 'string' && label ? label : row.name,
              description: fit.fits ? 'local Ollama · estimated memory fit' : fit.reason, provider: 'ollama', bytes: size, source: 'system', enabled: fit.fits,
              running:!!mounted,isDefault: row.name.startsWith('notch-hf-'), isNew: false, priceFactor: 0, tags: ['local'],
              maxInputTokens: fit.nativeContext, maxOutputTokens, availableContextWindows: fit.choices, defaultContextWindow: contextWindow,
              recommendedContextWindow:fit.contextWindow, requestedContextWindow:host.modelManager?.requestedContext(key),
              efforts: [], defaultEffort: null, supportsDisabled: true });
          }
        }
        // A failed transport is not an empty inventory; stale entries cannot start a local turn.
        for(const row of retained)if(!unique.has(row.key)){unique.set(row.key,{...row});nextEndpoints.set(row.key,endpoints.get(row.key));nextProfiles.set(row.key,{...profiles.get(row.key)});unverified.add(row.key);}
        const missingEngines=[];
        const engineModels=async(label,method)=>{
          try{return await host.modelManager?.[method]?.(hardware)??[];}
          catch{missingEngines.push(label);return [];}
        };
        for (const row of await engineModels('MLX','mlxModels')) { unique.set(row.key,{...row,running:row.key==='mlx/'+runtime.loadedMlxModel()}); nextProfiles.set(row.key,{contextWindow:row.defaultContextWindow,nativeContext:row.maxInputTokens,maxOutputTokens:row.maxOutputTokens}); }
        for(const row of await engineModels('Strata','strataModels')){unique.set(row.key,row);nextEndpoints.set(row.key,'http://127.0.0.1:11438/v1');nextProfiles.set(row.key,{contextWindow:row.defaultContextWindow,nativeContext:row.maxInputTokens,maxOutputTokens:row.maxOutputTokens});}
        for (const row of await engineModels('Colibri','colibriModels')) { unique.set(row.key,row); nextEndpoints.set(row.key,'http://127.0.0.1:11437/v1'); nextProfiles.set(row.key,{contextWindow:row.defaultContextWindow,nativeContext:row.maxInputTokens,maxOutputTokens:row.maxOutputTokens}); }
        const nextModels=[...unique.values()];
        let nextDefault=nextModels.find(row=>row.isDefault&&row.enabled)?.key||nextModels.find(row=>row.enabled)?.key;
        if (host.modelManager) {
          const cloud = await host.modelManager.cloudCatalog().catch(()=>[]);
          cloud.push(...(host.modelManager.connections?.rows(host.modelManager.context) ?? []));
          for (const row of cloud) nextProfiles.set(row.key, { contextWindow: row.defaultContextWindow, nativeContext:row.maxInputTokens, maxOutputTokens: row.maxOutputTokens });
          nextModels.push(...cloud);
        }
        if(hardware.mlxSupported)nextDefault=nextModels.find(row=>row.provider==='mlx'&&row.enabled)?.key||nextDefault;
        if(nextDefault)nextModels.unshift({...nextModels.find(row=>row.key===nextDefault),key:'auto',displayName:'local model',isDefault:true});
        models=nextModels;defaultModel=nextDefault;endpoints=nextEndpoints;profiles=nextProfiles;unverifiedModels=unverified;
        const warnings=[];
        if(unverified.size)warnings.push('Could not refresh Ollama. Showing cached models; start Ollama or refresh to retry.');
        if(missingEngines.length)warnings.push(`Could not refresh ${missingEngines.join(', ')}. Check the engine and model folder, then refresh.`);
        discoveryWarning=warnings.join(' ')||undefined;
        cachedRevision=revision;fetchedAt=unverified.size?0:Date.now();return models;
      })().finally(() => { pending = undefined; });
      const rows=await pending;return cachedRevision===modelRevision?rows:host.listModels(true);
    },
    async loadSession(id, cwd, executionTarget) {
      await fs.mkdir(sessions, { recursive: true });
      const remote = executionTarget?.host?.kind === 'ssh';
      const realCwd = remote ? path.posix.normalize(cwd) : await localWorkspace(cwd || process.cwd());
      try {
        const raw = await fs.readFile(sessionFile(sessions, id), 'utf8');
        const state = JSON.parse(raw);
        if (state.version !== 1 || state.cwd !== realCwd || !Array.isArray(state.messages) || (state.executionTarget?.host?.id ?? null) !== (remote ? executionTarget.host.id : null)) throw new Error('Notch session belongs to a different workspace or has an unsupported format.');
        return state;
      } catch (error) { if (error.code !== 'ENOENT') throw error; return { version: 1, cwd: realCwd, ...(remote ? {executionTarget} : {}), messages: [], createdAt: new Date().toISOString() }; }
    },
    async saveSession(id, state) {
      await fs.mkdir(sessions, { recursive: true });
      const file = sessionFile(sessions, id), temporary = `${file}.${randomUUID()}.tmp`, data = JSON.stringify(state);
      if (Buffer.byteLength(data) > 64 * 2 ** 20) throw new Error('Session exceeds the 64 MiB storage limit; history was not overwritten.');
      try { await fs.writeFile(temporary, data, { mode: 0o600, flag: 'wx', flush: true }); await fs.rename(temporary, file); }
      finally { await fs.unlink(temporary).catch(() => {}); }
    },
    async openCheckpoints(id, cwd, executionTarget) {
      const file = sessionFile(path.join(dataDirectory, 'notch-undo'), id);
      const remote = executionTarget?.host?.kind === 'ssh' ? await host.remoteWorkspace(executionTarget) : undefined;
      return CheckpointManager.open(cwd, file, remote?.checkpointFiles);
    },
    async acquireRewind(id) {
      if (queries.get(id)?.active || rewinding.has(id)) throw new Error('Finish the active turn or undo before restoring files.');
      // Reserve before reading: a short new turn could otherwise save between these reads.
      rewinding.add(id);
      let state, checkpoints;
      try {
        const stored = JSON.parse(await fs.readFile(sessionFile(sessions, id), 'utf8'));
        state = await host.loadSession(id, stored.cwd, stored.executionTarget);
        checkpoints = await host.openCheckpoints(id, state.cwd, state.executionTarget);
      } catch (error) {
        rewinding.delete(id);
        throw error;
      }
      let released = false;
      const rewindFiles = async (messageId, options = {}) => {
        if (released) throw new Error('Undo access has been released.');
        const dryRun = typeof options === 'boolean' ? options : options.dryRun;
        const result = await checkpoints.preview(messageId);
        if (!dryRun && result.canRewind) {
          await checkpoints.undo(messageId);
          state.messages.push({ role: 'user', content: 'Files from the selected turn and later turns were restored by the user. Inspect current files before continuing; do not replay undone actions.' });
          state.contextUsage = null;
          await host.saveSession(id, state);
          const query = queries.get(id);
          if (query) query.state = structuredClone(state);
          host.workspaceSearch.invalidate(state.cwd);
        }
        return result;
      };
      return { rewindFiles, async rewind(messageId, scope, dryRun) {
        if (scope !== 'files') throw new Error('Choose file undo to restore changes. Conversation rewind is unavailable.');
        const result = await rewindFiles(messageId, { dryRun });
        return { ...result, status: result.canRewind ? (dryRun ? 'ready' : 'success') : 'unavailable' };
      }, async prepareReplacement() {}, async release() { if (!released) { released = true; rewinding.delete(id); } } };
    },
    async archiveTranscript(id, messages) {
      sessionFile(sessions, id);
      const directory = path.join(sessions, `${id}.archives`);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, `${Date.now()}-${randomUUID()}.json`), JSON.stringify({ version: 1, messages }), { mode: 0o600, flag: 'wx' });
    },
    async journal(id, event) { await fs.mkdir(sessions, { recursive: true }); await fs.appendFile(`${sessionFile(sessions, id)}.actions`, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 }); },
    async hasSession(id) { try { await fs.access(sessionFile(sessions, id)); return true; } catch { return false; } },
    query(request) {
      if (host.phone) request = host.phone.prepare(request);
      const automation=host.automations?.queryOptions(request.resumeSessionId||request.sessionId);
      if(automation)request={...request,automation};
      const model = host.resolveModelChoice(request.model);
      if(managed(model)&&lifecycle.busy)throw Error('Wait for the local model to finish loading or ejecting.');
      const id = request.resumeSessionId || request.sessionId;
      const current = queries.get(id);
      // A closed turn may still be saving interrupted tool activity. Do not let a
      // resumed query race that final save and overwrite its newer history.
      if (id && ((current && (current.active || (!current.closed && !current.ended))) || rewinding.has(id))) throw new Error('This session is already open or restoring files.');
      const query = new NotchQuery(host, { ...request, model, cwd: request.cwd || process.cwd() }, {
        runTurn: async turn => {
          if (rewinding.has(turn.sessionId)) throw new Error('Finish undo before starting another turn.');
          // Memory may have changed since the picker opened; size again before loading.
          if (managed(turn.model)) await host.listModels(true);
          const model = host.resolveModelChoice(turn.model);
          assertModelVerified(model);
          const connection = isConnection(model) ? host.modelManager.connections.get(model) : undefined;
          const apiKey = model.startsWith('openrouter/') ? await host.modelManager?.key('openrouter') : connection?.apiKey;
          turn = { ...turn, knowledge: host.knowledge, prepareLocalModel:managed(model)?()=>lifecycle.prepare(model):undefined, instructions: desktopInstructionsForContext(turn.instructions, profiles.get(model)?.contextWindow || 8192) };
          if (model.startsWith('openrouter/') && !apiKey) throw new Error('Connect an OpenRouter API key in the model picker.');
          const remoteWorkspace = request.executionTarget?.host?.kind === 'ssh' ? await host.remoteWorkspace(request.executionTarget, turn.signal) : undefined;
          return runTurn({ ...turn, model, apiKey, remoteWorkspace, webSettings: async () => await host.webResearch?.configuration() ?? { enabled: true, searchProvider: 'duckduckgo', browser: 'auto' }, workspaceMode: await host.modelManager?.getWorkspaceMode?.() ?? 'shared', workspaceSearch: (operation, params, cwd, signal) => host.workspaceSearch.tool(operation, cwd, params, signal),
            onLifecycle: async (event, payload) => {
              if (event === 'pre-tool' && !['read', 'grep', 'glob'].includes(payload.tool)) host.workspaceSearch.invalidate(turn.cwd);
              if (event === 'post-tool' && !['read', 'grep', 'glob'].includes(payload.tool)) host.workspaceSearch.invalidate(turn.cwd);
              await turn.onLifecycle?.(event, payload);
            },
            ripgrepPath: process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'notch-rg.exe') : undefined,
            baseUrl: model.startsWith('openrouter/') ? 'https://openrouter.ai/api/v1' : connection?.baseUrl ?? endpoints.get(model), contextWindow: profiles.get(model)?.contextWindow || (model.startsWith('colibri/') ? 16384 : 8192), automaticContext: model.startsWith('ollama/') && !host.modelManager?.requestedContext?.(model), availableContextWindows: profiles.get(model)?.choices, refreshContextWindows: async()=>{await host.listModels(true);return profiles.get(model)?.choices || [];}, strataAutoContext: model.startsWith('strata/') ? !host.modelManager?.requestedContext(model) : undefined, colibriAutoContext: model.startsWith('colibri/') ? !host.modelManager?.requestedContext(model) : undefined, nativeContextWindow:profiles.get(model)?.nativeContext, maxOutputTokens: profiles.get(model)?.maxOutputTokens, ollamaBatch: 128, ollamaKeepAlive: await lifecycle.keepAlive(model), fallbacks: model.startsWith('openrouter/') ? host.modelManager?.fallbacks(model) : undefined });
        },
      });
      queries.set(query.id, query);
      host.phone?.attach(query, request);
      void query.task.finally(() => { if (queries.get(query.id) === query) queries.delete(query.id); });
      return query;
    },
    async prepare(request) { host.phone?.note(request); let attached = false; return { attach(prompt) { if (attached) throw new Error('Prepared session already attached.'); attached = true; return host.query({ ...request, prompt }); }, async close() { attached = true; } }; },
  };
  host.automations=createAutomations(dataDirectory,{host});
  host.runtimeMaintenance=createRuntimeMaintenance();
  lifecycle=createLocalModelLifecycle({fetcher,runtime,preferenceFile:path.join(dataDirectory,'manual-model-mounts.json'),catalog:async key=>{const rows=await host.listModels(true);assertModelVerified(key);return rows;},endpoint:key=>endpoints.get(key),
    invalidate:()=>{modelRevision++;fetchedAt=0;},
    context:(key,row)=>key.startsWith('ollama/')||host.modelManager?.requestedContext?.(key)?row.defaultContextWindow:undefined,
    assertIdle:()=>{if(host.teams.busy()||[...queries.values()].some(query=>query.active&&managed(query.model)))throw Error('Finish or interrupt the current local response before loading or ejecting a model.');}});
  host.teams=createTeams({
    choose:()=>host.chooseTeamDirectory(), hardware:detectHardware,
    refresh:()=>host.listModels(true), invalidate:cwd=>host.workspaceSearch.invalidate(cwd),
    resolve(key) {
      if(!key || key==='auto')throw Error('Pick a specific model for this worker.');
      host.resolveModelChoice(key);
      assertModelVerified(key);
      const profile=profiles.get(key);
      const base=isConnection(key)?host.modelManager.connections.get(key):{...parseByokRef(key),baseUrl:endpoints.get(key)};
      return {...base,contextWindow:profile?.contextWindow,nativeContextWindow:profile?.nativeContext,
        maxOutputTokens:profile?.maxOutputTokens,ollamaBatch:128};
    },
    async prepare(spec, signal) {
      const key=(spec.provider==='__custom__'?'custom':spec.provider)+'/'+spec.model;
      if(spec.provider==='openrouter') {
        const apiKey=await host.modelManager.key('openrouter');
        if(!apiKey)throw Error('Connect OpenRouter in Manage models.');
        return {...spec,apiKey,baseUrl:'https://openrouter.ai/api/v1',fallbacks:host.modelManager.fallbacks(key)};
      }
      if(isConnection(key))return spec;
      await host.listModels(true);
      signal.throwIfAborted();
      host.resolveModelChoice(key);
      assertModelVerified(key);
      if(lifecycle.busy)throw Error('Wait for the model to finish loading.');
      await lifecycle.prepare(key);
      const profile=profiles.get(key);
      return {...spec,baseUrl:endpoints.get(key),contextWindow:profile?.contextWindow,
        nativeContextWindow:profile?.nativeContext, maxOutputTokens:profile?.maxOutputTokens,
        ollamaKeepAlive:await lifecycle.keepAlive(key)};
    },
  });
  return host;
}
