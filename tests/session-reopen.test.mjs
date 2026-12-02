import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHost } from '../src/notch-host.mjs';

test('reopening a closing session waits for interrupted tool cleanup and its final history save', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notch-session-reopen-'));
  t.mock.method(os, 'homedir', () => root);
  const workspace = path.join(root, 'project'); await fs.mkdir(workspace);
  let started, interrupted, finishCleanup;
  const turnStarted = new Promise(resolve => { started = resolve; });
  const turnInterrupted = new Promise(resolve => { interrupted = resolve; });
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const model = 'openrouter/fixture/session';
  const host = createHost(path.join(root, 'profile'), {
    fetcher: async () => { throw Error('This test must not access the network.'); },
    runTurn: async turn => {
      if (turn.messages.at(-1).content === 'First task') {
        started();
        await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }));
        interrupted();
        await cleanup;
        throw turn.signal.reason;
      }
      return { status: 'completed', messages: [...turn.messages, { role: 'assistant', content: 'Resumed successfully' }] };
    },
  });
  host.resolveModelChoice = () => model;
  host.modelManager = { key: async () => 'fixture-only', fallbacks: () => [] };
  let first, closing, resumed;
  try {
    first = host.query({ cwd: workspace, sessionId: 'same-chat', model, prompt: 'First task' });
    await turnStarted;
    closing = first.close();
    await turnInterrupted;
    assert.equal(first.closed, true);
    assert.ok(first.active, 'Closing must still await the interrupted turn');
    assert.throws(() => {
      resumed = host.query({ cwd: workspace, sessionId: 'same-chat', model, prompt: 'Too early' });
    }, /already open|finishing/, 'The previous turn must finish saving before the same chat can reopen');
    finishCleanup(); await closing; await first.task;
    resumed = host.query({ cwd: workspace, sessionId: 'same-chat', model, prompt: 'Continue' });
    const events = []; for await (const event of resumed) events.push(event);
    assert.equal(events.at(-1).is_error, false);
    const saved = await host.loadSession('same-chat', workspace);
    assert.deepEqual(saved.messages.map(message => message.content), ['First task', 'Continue', 'Resumed successfully']);
  } finally {
    finishCleanup();
    await closing;
    await first?.close(); await first?.task;
    await resumed?.close(); await resumed?.task;
    await host.workspaceSearch.shutdown();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('opening file undo reserves the session before its checkpoint read completes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notch-session-undo-open-'));
  t.mock.method(os, 'homedir', () => root);
  const workspace = path.join(root, 'project'); await fs.mkdir(workspace);
  const model = 'openrouter/fixture/session';
  const host = createHost(path.join(root, 'profile'), {
    fetcher: async () => { throw Error('This test must not access the network.'); },
    runTurn: async turn => ({ status: 'completed', messages: turn.messages }),
  });
  host.resolveModelChoice = () => model;
  host.modelManager = { key: async () => 'fixture-only', fallbacks: () => [] };
  const id = 'undo-open-chat';
  let checkpointOpened, finishOpen;
  const opened = new Promise(resolve => { checkpointOpened = resolve; });
  const openGate = new Promise(resolve => { finishOpen = resolve; });
  const openCheckpoints = host.openCheckpoints;
  let holdNextOpen = true;
  t.mock.method(host, 'openCheckpoints', async (...args) => {
    const checkpoint = await openCheckpoints(...args);
    if (holdNextOpen) { holdNextOpen = false; checkpointOpened(); await openGate; }
    return checkpoint;
  });
  const resume = () => host.query({ cwd: workspace, resumeSessionId: id, model, prompt: 'Continue' });
  let opening, lease, replacement, resumed;
  try {
    await assert.rejects(host.acquireRewind(id), { code: 'ENOENT' });
    const initial = await host.loadSession(id, workspace);
    initial.messages.push({ role: 'user', content: 'Earlier turn' });
    await host.saveSession(id, initial);
    opening = host.acquireRewind(id);
    await opened;
    assert.throws(() => { resumed = resume(); }, /restoring files/, 'A resumed task must not write after Undo reads an older session snapshot');
    finishOpen(); lease = await opening; await lease.release();
    replacement = await host.acquireRewind(id);
    await lease.release();
    assert.throws(() => { resumed = resume(); }, /restoring files/, 'A second release of the previous Undo must not free the new Undo');
    await replacement.release();
    resumed = resume();
    const events = []; for await (const event of resumed) events.push(event);
    assert.equal(events.at(-1).is_error, false);
    assert.deepEqual((await host.loadSession(id, workspace)).messages.map(row => row.content), ['Earlier turn', 'Continue']);
  } finally {
    finishOpen();
    if (!lease) await (await opening?.catch(() => {}))?.release();
    await replacement?.release();
    await resumed?.close(); await resumed?.task;
    await host.workspaceSearch.shutdown();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  }
});
