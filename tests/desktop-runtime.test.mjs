import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runCli } from '../src/cli-bridge.mjs';
import { runDesktopTurn, CheckpointManager, withTaskWorkspace } from '../vendor/notch-core/desktop-harness.js';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notch-runtime-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('the CLI child runs in Node mode even when the bridge is called outside Electron', async t => {
  const cwd = await fixture(t), entry = path.join(cwd, 'mode.cjs');
  await fs.writeFile(entry, "console.log(process.env.ELECTRON_RUN_AS_NODE)");
  const { stdout } = await runCli([], { cwd, entry, executable: process.execPath });
  assert.equal(stdout.trim(), '1');
});

function turn(cwd, tools) {
  return { cwd, sessionId: 'local-parity', model: 'ollama/fixture', baseUrl: 'http://127.0.0.1:18888',
    contextWindow: 32768, accessMode: 'approve', tools, messages: [{ role: 'user', content: 'Inspect the example.' }],
    signal: AbortSignal.timeout(30000), checkpoints: new CheckpointManager(), approve: async () => false };
}

test('an explicit desktop model goes straight to chat without probing another endpoint', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/api/tags') return Response.json({ models: [] });
    return Response.json({ message: { role: 'assistant', content: 'READY' }, done: true });
  });
  const result = await runDesktopTurn(turn(await fixture(t), ['Read']));
  assert.equal(result.text, 'READY');
  assert.deepEqual(requests, ['/api/chat']);
});

test('browser fill limits survive without a grammar that expands to 8000 repetitions', async t => {
  let schema;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    schema = body.tools.find(tool => tool.function.name === 'browser_interact')?.function.parameters;
    return Response.json({ message: { role: 'assistant', content: 'READY' }, done: true });
  });
  await runDesktopTurn(turn(await fixture(t), ['BrowserInteract']));
  const value = schema.properties.steps.items.properties.value;
  assert.equal(value.maxLength, undefined);
  assert.match(value.description, /8000/);
});

test('a failing node --test run cannot be reported as complete', async t => {
  const cwd = await fixture(t);
  await fs.writeFile(path.join(cwd, 'deposit.test.cjs'), "require('node:assert/strict').equal(3, 30)");
  // A nested Node test runner otherwise skips the entire fixture and exits successfully.
  const parent = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (parent !== undefined) process.env.NODE_TEST_CONTEXT = parent; });
  let calls = 0, failed = false;
  t.mock.method(globalThis, 'fetch', async url => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/tags') return Response.json({ models: [] });
    assert.equal(endpoint, '/api/chat');
    return Response.json({ message: calls++ ?
      { role: 'assistant', content: 'All checks passed.' } :
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'shell', arguments: { command: 'node --test' } } }] },
      done: true, done_reason: 'stop' });
  });
  const res = await runDesktopTurn({ ...turn(cwd, ['Bash']), accessMode: 'full-access', maxIterations: 4,
    onToolResult: (name, text, error) => { failed = name === 'shell' && error && text.includes('deposit.test.cjs'); } });
  assert.equal(failed, true, 'The project test must actually run and fail.');
  assert.equal(res.status, 'verification-failed');
  assert.match(res.text, /node --test/);
});

test('a private checkout fits a long Windows profile and returns changes', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t), cwd = path.join(root, 'demo');
  const previous = process.env.USERPROFILE;
  process.env.USERPROFILE = path.join(root, 'p'.repeat(Math.max(1, 128 - root.length)));
  t.after(() => { if (previous === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previous; });
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 'quote.js'), 'before');
  await withTaskWorkspace({ cwd, accessMode: 'approve', isolateTasks: () => true, log() {} }, async task => {
    assert.notEqual(task.cwd, cwd);
    await fs.writeFile(path.join(task.cwd, 'quote.js'), 'after');
  });
  assert.equal(await fs.readFile(path.join(cwd, 'quote.js'), 'utf8'), 'after');
});

test('a local custom model gets fewer tools only in read-only mode', async t => {
  const cwd = await fixture(t), requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body).tools.map(tool => tool.function.name));
    const frame = { id: 'test', choices: [{ index: 0, delta: { content: 'READY' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const options = { ...turn(cwd, ['Read', 'Write', 'Edit', 'Bash']), model: 'custom/fixture', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:48237/v1' };
  await runDesktopTurn({ ...options, accessMode: 'read-only' });
  await runDesktopTurn(options);
  await runDesktopTurn({ ...options, accessMode: 'read-only', baseUrl: 'https://localhost.example.org/v1' });
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0], ['read', 'notch_tool_error']);
  assert(requests[1].includes('write') && requests[2].includes('write'));
});

test('small windows keep coding tools and project MCP when the bundled workbench catalog cannot fit', async t => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    sent.push(JSON.parse(init.body).tools.map(tool => tool.function.name));
    return Response.json({ message: { role: 'assistant', content: 'READY' }, done: true });
  });
  const server = (name, size) => {
    const instance = new McpServer({ name, version: '1' });
    instance.registerTool('inspect', { description: 'Read data. '.repeat(size), inputSchema: {} }, async () => ({ content: [] }));
    return { type: 'sdk', instance };
  };
  for (const [contextWindow, size] of [[8192, 2400], [32768, 2400], [8192, 1]]) {
    const mcpServers = { 'browser-use': server('browser-use', size), project: server('project', 1) };
    const result = await runDesktopTurn({ ...turn(await fixture(t), ['Read']), contextWindow, mcpServers });
    assert.equal(result.text, 'READY');
    assert.ok(sent.at(-1).includes('read'));
    assert.ok(sent.at(-1).includes('mcp__project__inspect'));
    assert.equal(sent.at(-1).includes('mcp__browser-use__inspect'), contextWindow === 32768 || size === 1);
  }
  assert.equal(sent.length, 3);
});
