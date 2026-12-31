import test from 'node:test';
import assert from 'node:assert/strict';
import { NotchQuery } from '../src/notch-query.mjs';

const models = ['openrouter/a', 'openrouter/b'];
const host = { loadSession: async () => ({ messages: [] }), saveSession: async () => {}, journal: async () => {}, listModels: async () => models.map(key => ({ key, enabled: true })) };
/** A chat whose first turn leaves a summary running. */
async function chat(runTurn) {
  const aborted = []; let release, started; const held = new Promise(resolve => { release = resolve; }), running = new Promise(resolve => { started = resolve; });
  async function* prompt() { yield { message: { content: 'Hello' } }; await held; }
  const query = new NotchQuery(host, { cwd: process.cwd(), prompt: prompt(), model: models[0] }, { runTurn: async turn => {
    started();
    assert.ok(turn.ahead);
    assert.equal(turn.ahead, query.ahead);
    // Stands in for the request that writes the summary.
    query.ahead.job = { controller: { abort: () => aborted.push('summary') }, settled: false };
    return runTurn(turn);
  } });
  // Leaving a for-await loop early would close the chat.
  const events = (async () => { while (true) { const { value, done } = await query.next(); if (done || value.type === 'result') return; } })();
  await running; return { query, aborted, release, events };
}
const reply = async turn => ({ status: 'completed', text: 'Done', messages: turn.messages });

test('a summary keeps running after a normal turn, and stops when the chat closes', async () => {
  const { query, aborted, release, events } = await chat(reply); await events;
  assert.deepEqual(aborted, []); assert.equal(query.ahead.running, true);
  await query.close(); release(); assert.deepEqual(aborted, ['summary']); assert.equal(query.ahead.running, false);
});
test('switching models drops a summary that the old model is writing', async () => {
  const { query, aborted, release, events } = await chat(reply); await events; assert.deepEqual(aborted, []);
  await query.setModel(models[1]); assert.deepEqual(aborted, ['summary']); await query.close(); release();
});
test('stopping a turn also stops its summary', async () => {
  const { query, aborted, release } = await chat(turn => new Promise((_, reject) => turn.signal.addEventListener('abort', () => reject(turn.signal.reason), { once: true })));
  await query.interrupt(); assert.deepEqual(aborted, ['summary']); await query.close(); release();
});
