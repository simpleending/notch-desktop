import { randomUUID } from 'node:crypto';

type Fetcher = (url: string, init: RequestInit & { signal: AbortSignal }) => Promise<Response>;

// Start happens outside this function. A rejected launch must never stop
// somebody else's active engine. Every subsequent failure needs cleanup.
export async function withVerifiedColibri<T>(
  baseUrl: string,
  signal: AbortSignal | undefined,
  stop: () => Promise<void>,
  save: (id: string) => Promise<T>,
  request: Fetcher = fetch,
): Promise<T> {
  const deadline = (ms: number) => signal
    ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
    : AbortSignal.timeout(ms);
  try {
    signal?.throwIfAborted();
    const response = await request(baseUrl + '/models', { signal: deadline(3000) });
    if (!response.ok) throw new Error('Colibri model list failed (HTTP ' + response.status + '). Try loading the model again.');
    const inventory = await response.json();
    const model = inventory?.data?.[0]?.id;
    if (typeof model !== 'string' || !model.trim()) {
      throw new Error('Colibri reported no loaded model. Try loading the model again.');
    }
    const tools = [{ type: 'function', function: {
      name: 'notch_setup_probe', description: 'A harmless setup check.',
      parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    } }];
    const post = async (messages: unknown[]) => {
      signal?.throwIfAborted();
      const reply = await request(baseUrl + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: deadline(600000),
        body: JSON.stringify({ model, messages, tools, stream: false, max_tokens: 128, temperature: 0 }),
      });
      if (!reply.ok) throw new Error('Colibri tool validation failed (HTTP ' + reply.status + ').');
      return (await reply.json())?.choices?.[0]?.message;
    };
    const user = { role: 'user', content: 'Call notch_setup_probe with ok=true. Do not answer with text.' };
    const message = await post([user]);
    const call = Array.isArray(message?.tool_calls) && message.tool_calls.length === 1 ? message.tool_calls[0] : null;
    let valid = false;
    if (typeof call?.id === 'string' && call.id.trim() && call.function?.name === 'notch_setup_probe') {
      try { valid = JSON.parse(call.function.arguments)?.ok === true; } catch { /* incomplete model output */ }
    }
    if (!valid) throw new Error('Colibri did not produce a valid tool call. Previous model selection is unchanged.');
    const receipt = 'NOTCH_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const second = await post([user, message, { role: 'tool', tool_call_id: call.id, content: receipt },
      { role: 'user', content: 'Reply with only the receipt from the tool result. Do not call another tool.' }]);
    if (typeof second?.content !== 'string' || ![receipt, JSON.stringify(receipt)].includes(second.content.trim())) {
      throw new Error('Colibri did not read the tool result correctly. Previous selection is unchanged.');
    }
    signal?.throwIfAborted();
    return await save(model);
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
