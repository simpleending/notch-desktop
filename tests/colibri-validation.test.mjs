import {test} from 'node:test';
import {withVerifiedColibri} from '../vendor/notch-cli/src/providers/colibri-validation.ts';
import assert from 'node:assert/strict';

const inventory = { data: [{ id: 'fixture-model' }] };
const respond = (body, status = 200) => Response.json(body, { status });

for (const [name, body, status, message] of [
  ['empty inventory', { data: [] }, 200, /no loaded model/i],
  ['missing id', { data: [{}] }, 200, /no loaded model/i],
  ['unavailable', inventory, 503, /503/],
]) test('Colibri releases a started engine on ' + name, async () => {
  let stops = 0;
  await assert.rejects(withVerifiedColibri('http://localhost', undefined,
    async () => { stops++; }, async () => assert.fail('should not save'),
    async () => respond(body, status)), message);
  assert.equal(stops, 1);
});

test('Colibri cancels the inventory read and stops once', async () => {
  const controller = new AbortController();
  let stops = 0;
  await assert.rejects(withVerifiedColibri('http://localhost', controller.signal,
    async () => { stops++; }, async () => assert.fail('should not save'),
    async (_, {signal}) => {
      controller.abort();
      signal.throwIfAborted();
      return respond(inventory);
    }), { name: 'AbortError' });
  assert.equal(stops, 1);
});

test('Colibri requires a real tool call id before sending a result', async () => {
  let stops = 0;
  await assert.rejects(withVerifiedColibri('http://localhost', undefined,
    async () => { stops++; }, async () => assert.fail('should not save'),
    async url => url.endsWith('/models') ? respond(inventory) : respond({ choices: [{ message: { tool_calls: [
      {function: { name: 'notch_setup_probe', arguments: '{"ok":true}' }}
    ] } }] })), /valid tool call/);
  assert.equal(stops, 1);
});

test('Colibri records a model only after it reads back the tool result', async () => {
  let calls = 0;
  const result = await withVerifiedColibri('http://localhost', undefined,
    async () => assert.fail('should stay active'), async model => model,
    async (url, init) => {
      calls++;
      if (url.endsWith('/models')) return respond(inventory);
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'fixture-model');
      assert.equal(body.stream, false);
      if (calls === 2) return respond({ choices: [{ message: { role: 'assistant', tool_calls: [
        { id: 'test1', function: { name: 'notch_setup_probe', arguments: '{"ok":true}' }}
      ] } }] });
      const tool = body.messages.find(m => m.role === 'tool');
      assert.equal(tool.tool_call_id, 'test1');
      return respond({ choices: [{ message: { content: tool.content } }] });
    });
  assert.equal(calls, 3);
  assert.equal(result, 'fixture-model');
});
