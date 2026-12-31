import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { runDesktopTurn, CheckpointManager, CompactionAhead, estimateTokens } from '../vendor/notch-core/desktop-harness.js';

const user = content => ({ role: 'user', content }), assistant = content => ({ role: 'assistant', content });
const round = (id, toolName, input, value, isError = false) => [
  { role: 'assistant', content: [{ type: 'tool-call', toolName, toolCallId: id, input }] },
  { role: 'tool', content: [{ type: 'tool-result', toolName, toolCallId: id, output: { type: 'json', value: { content: value, isError } } }] },
];
const filler = (from, to) => Array.from({ length: to - from }, (_, i) => [user(`Step ${from + i}.`), assistant(`Step ${from + i} is done. ${'More detail here. '.repeat(20)}`)]).flat();
const stream = (delta, reason = 'stop') => {
  const frame = (value, finish_reason = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`;
  return new Response(`${frame(delta)}${frame({}, reason)}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
};
const written = content => Response.json({ id: 's', object: 'chat.completion', created: 1, model: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
async function setup(t, reply) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'notch-compaction-quality-')); t.after(() => rm(cwd, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).endsWith('/chat/completions')) throw Error('Metadata unavailable');
    return reply(JSON.parse(options.body));
  });
  return { cwd, sessionId: 'quality', model: 'openrouter/openai/gpt-4.1', apiKey: 'fixture-only', contextWindow: 16384, maxOutputTokens: 1024, accessMode: 'full-access', signal: AbortSignal.timeout(30000), checkpoints: new CheckpointManager(), tools: ['Write'], approve: async () => true };
}
const work = () => [user('Build the invoice app. Store amounts in integer cents.'),
  ...round('w', 'write', { path: 'src/invoice.ts', content: 'export {}' }, 'Written.'),
  ...round('s', 'shell', { command: 'npm run check:totals' }, 'Error: totals differ by 3 cents', true), assistant('The totals check failed.')];

test('the summary sees files, commands and errors, and the exact record survives it', async t => {
  let asked = '', last;
  const turn = await setup(t, body => { if (!body.stream) { asked = JSON.stringify(body.messages); return written('The invoice app is in progress.'); } last = JSON.stringify(body.messages); return stream({ content: 'Done.' }); });
  await runDesktopTurn({ ...turn, messages: [...work(), ...filler(0, 90), user('Go on.')] });
  for (const fact of ['src/invoice.ts', 'npm run check:totals', 'totals differ by 3 cents']) { assert.ok(asked.includes(fact), `summarizer: ${fact}`); assert.ok(last.includes(fact), `next request: ${fact}`); }
});

test('a local model answers from the record and is never asked for a summary', async t => {
  let summaries = 0, last, archived = 0;
  const turn = await setup(t, body => { if (!body.stream) { summaries++; return written('x'); } last = JSON.stringify(body.messages); return stream({ content: 'Done.' }); });
  const result = await runDesktopTurn({ ...turn, model: 'lmstudio/fixture', apiKey: undefined, byokProvider: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1', ahead: new CompactionAhead(), messages: [...work(), ...filler(0, 90), user('Go on.')], onCompact: async () => { archived++; } });
  assert.equal(result.compressed, true); assert.equal(summaries, 0); assert.equal(archived, 1);
  for (const fact of ['integer cents', 'src/invoice.ts', 'npm run check:totals', 'totals differ by 3 cents']) assert.ok(last.includes(fact), fact);
});

test('one long build finishes instead of exceeding the selected context', async t => {
  const total = 24; let next = 0;
  const turn = await setup(t, body => {
    if (!body.stream) return written('Files are being written.');
    if (next === total) return stream({ content: 'All files are written.' });
    const id = next++;
    return stream({ tool_calls: [{ index: 0, id: `c${id}`, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: `file-${id}.ts`, content: `export const n${id} = '${'x'.repeat(3000)}';\n` }) } }] }, 'tool_calls');
  });
  const result = await runDesktopTurn({ ...turn, maxIterations: 60, messages: [user('Write 24 files.')] });
  assert.equal(result.text, 'All files are written.'); assert.equal((await readdir(turn.cwd)).filter(name => name.startsWith('file-')).length, total);
});

test('a cloud chat writes its summary beside one turn and uses it in the next', async t => {
  let summaries = 0; const ahead = new CompactionAhead(); t.after(() => ahead.cancel());
  const turn = await setup(t, body => { if (!body.stream) { summaries++; return written('AHEAD_SUMMARY'); } return stream({ content: 'Done.' }); });
  // Find a chat between 65% and 80% of the room.
  let first;
  for (let size = 30; size < 90 && !summaries; size += 4) { first = await runDesktopTurn({ ...turn, ahead, messages: [...filler(0, size), user('Go on.')] }); assert.doesNotMatch(JSON.stringify(first.messages), /AHEAD_SUMMARY/); await wait(20); }
  assert.equal(summaries, 1); while (ahead.running) await wait(5);
  const second = await runDesktopTurn({ ...turn, ahead, messages: [...JSON.parse(JSON.stringify(first.messages)), ...filler(100, 118), user('And now?')] });
  assert.equal(summaries, 1); assert.match(JSON.stringify(second.messages), /AHEAD_SUMMARY/); assert.ok(estimateTokens(second.messages) < estimateTokens(first.messages));
});

test('an automation with a token limit never starts an uncounted summary', async t => {
  let summaries = 0; const ahead = new CompactionAhead();
  const turn = await setup(t, body => { if (!body.stream) { summaries++; return written('x'); } return stream({ content: 'Done.' }); });
  for (let size = 30; size < 74; size += 4) await runDesktopTurn({ ...turn, ahead, maxTotalTokens: 1_000_000, messages: [...filler(0, size), user('Go on.')] }).then(result => { if (result.compressed) size = 99; });
  assert.equal(ahead.running || ahead.ready, false); assert.ok(summaries <= 1);
});
