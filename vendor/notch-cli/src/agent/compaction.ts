/**
 * One compaction path for finished turns, for a single long turn, and for a
 * summary written ahead of time. It keeps the first request, the current
 * request and complete recent tool rounds word for word.
 */
import type { LanguageModel, ModelMessage } from 'ai';
import { generateText } from 'ai';
import { contextBudget, estimateTextTokens } from './context-budget.js';
import { estimateTokens, safeTailStart } from './compression.js';
import { CONTEXT_CLOSE, CONTEXT_OPEN, formatRecord, assistantWords, summaryInput, summaryInstructions, tidySummary, workRecord } from './summary-input.js';

/** Share of the history allowance. Compact at .8, aim below .5, start ahead at .65. */
export const COMPACT_AT = .8, COMPACT_TARGET = .5, AHEAD_AT = .65;
const MAX_SUMMARY = 1024;
/** Share for the user's own words, and for recent turns that stay as they are. */
const RECORD_SHARE = .18, RECENT_SHARE = .25;

interface Plan { head: ModelMessage[]; request: ModelMessage; dropped: ModelMessage[]; keepFrom: number }

function lastUserIndex(messages: ModelMessage[]): number {
  let i = messages.length - 1;
  while (i >= 0 && messages[i]!.role !== 'user') i--;
  return i;
}

/** Choose what stays. Never split a tool call from its result. */
export function planCompaction(messages: ModelMessage[], historyBudget: number, target = COMPACT_TARGET): Plan | undefined {
  const user = lastUserIndex(messages);
  if (user < 0) return;
  const reserve = Math.min(MAX_SUMMARY + 600, Math.floor(historyBudget * .3));
  const room = Math.max(256, Math.floor(historyBudget * target) - reserve);
  const head = user > 0 ? messages.slice(0, 1) : [];
  const start = head.length;
  // Finished turns first. The whole current turn stays when it fits.
  // Keep as many recent turns as fit in their share, but at least the last one.
  // Scan each suffix once. Serializing every possible tail is quadratic in a long build.
  const suffixStart = (role: 'assistant' | 'user', after: number, limit: number) => {
    let first: number | undefined;
    for (let i = messages.length - 1; i > after; i--) {
      limit -= estimateTokens([messages[i]!]) + 1;
      if (limit < 0) break;
      if (messages[i]!.role === role) first = i;
    }
    return first;
  };
  const recent = suffixStart('user', start, historyBudget * RECENT_SHARE);
  for (const cut of new Set([recent ?? user, safeTailStart(messages, 4), user])) {
    if (cut > start && messages[cut]!.role === 'user' && estimateTokens([...head, ...messages.slice(cut)]) <= room) {
      return { head, request: messages[cut]!, dropped: messages.slice(start, cut), keepFrom: cut + 1 };
    }
  }
  // The current turn is too large on its own. Keep its request and its newest complete rounds.
  let last = messages.length - 1;
  while (last > user && messages[last]!.role !== 'assistant') last--;
  if (last === user) return start < user ? { head, request: messages[user]!, dropped: messages.slice(start, user), keepFrom: user + 1 } : undefined;
  const fixed = estimateTokens([...head, messages[user]!]);
  const keepFrom = suffixStart('assistant', user, room - fixed) ?? last;
  const dropped = [...messages.slice(start, user), ...messages.slice(user + 1, keepFrom)];
  return dropped.length ? { head, request: messages[user]!, dropped, keepFrom } : undefined;
}

function textOf(message: ModelMessage): string {
  return typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? part.text : '').join('');
}

/** Put the summary in front of the request that stays. Replace an older one instead of stacking. */
function withContext(message: ModelMessage, context: string): ModelMessage {
  const block = `${CONTEXT_OPEN}\n${context}\n${CONTEXT_CLOSE}\n\n---\n\n`;
  const clean = (text: string) => text.startsWith(CONTEXT_OPEN) && text.includes(CONTEXT_CLOSE) ? text.slice(text.indexOf(CONTEXT_CLOSE) + CONTEXT_CLOSE.length).replace(/^\s*---\s*/, '') : text;
  if (typeof message.content === 'string') return { role: 'user', content: block + clean(message.content) };
  const parts = message.content as Array<{ type: string; text?: string }>;
  const rest = parts[0]?.type === 'text' && parts[0].text!.startsWith(CONTEXT_OPEN) ? [{ ...parts[0], text: clean(parts[0].text!) }, ...parts.slice(1)] : parts;
  return { role: 'user', content: [{ type: 'text', text: block }, ...rest.filter(part => part.type !== 'text' || part.text)] } as ModelMessage;
}

export interface CompactOptions {
  model: LanguageModel; contextWindow: number; historyBudget?: number; signal?: AbortSignal; focus?: string;
  /** Lower this for small local models. The work record already holds the exact details. */
  maxSummaryTokens?: number;
  /** A small thinking model can spend the whole summary limit on thoughts and write nothing. */
  headers?: Record<string, string>;
  /** Share of the history to keep. Lower when more will be added before the swap. */
  target?: number;
  /** Use only what Notch can collect itself. Takes no model time. */
  instant?: boolean;
  /** Token allowance of an automation. usage throws code 'token-limit' when the summary spends the rest. */
  billing?: { remaining: () => number; usage: (input: number, output: number) => void };
}
export interface Prepared { plan: Plan; summary: string; record: string; modelWritten: boolean }

/** Ask for the summary. A failed or empty reply falls back to a shortened transcript. */
export async function prepareCompaction(messages: ModelMessage[], opts: CompactOptions): Promise<Prepared | undefined> {
  opts.signal?.throwIfAborted();
  const budget = contextBudget(opts.contextWindow);
  // Manual compaction should shrink the chat even when it fills only a fraction of the model window.
  const historyBudget = opts.historyBudget ?? Math.min(budget.history, estimateTokens(messages));
  const plan = planCompaction(messages, historyBudget, opts.target);
  if (!plan) return;
  // A summary inside the request that stays must reach the next summary too.
  const carried = textOf(plan.request).startsWith(CONTEXT_OPEN) ? [{ role: 'user', content: textOf(plan.request).split(CONTEXT_CLOSE)[0]! + CONTEXT_CLOSE } as ModelMessage] : [];
  const source = [...carried, ...plan.dropped];
  const record = formatRecord(workRecord(source), Math.floor(historyBudget * RECORD_SHARE));
  const room = historyBudget - estimateTokens([...plan.head, plan.request, ...messages.slice(plan.keepFrom)]) - estimateTextTokens(record) - 96;
  const maxOutputTokens = Math.min(opts.maxSummaryTokens ?? MAX_SUMMARY, budget.output, Math.max(64, Math.floor(room * .6)));
  const inputLimit = Math.max(256, opts.contextWindow - maxOutputTokens - Math.ceil(opts.contextWindow * .08) - 400);
  const collected = (): Prepared => ({ plan, summary: summaryInput(assistantWords(source), Math.max(200, Math.min(MAX_SUMMARY, Math.floor(room * .6)))), record, modelWritten: false });
  if (opts.instant) return collected();
  const transcript = summaryInput(source, inputLimit);
  const allowed = Math.min(maxOutputTokens, opts.billing ? opts.billing.remaining() - estimateTextTokens(transcript) - 400 : Infinity);
  if (allowed < 64) return collected();
  try {
    const result = await generateText({ model: opts.model, instructions: summaryInstructions(opts.focus), messages: [{ role: 'user', content: `<conversation>\n${transcript}\n</conversation>\n\nWrite the handover now.` }], maxOutputTokens: allowed, abortSignal: opts.signal, maxRetries: 0, ...(opts.headers ? { headers: opts.headers } : {}) });
    opts.billing?.usage(result.usage.inputTokens ?? 0, result.usage.outputTokens ?? 0);
    opts.signal?.throwIfAborted();
    const summary = tidySummary(result.text, result.finishReason === 'length');
    if (!summary) throw new Error('Empty compaction summary');
    return { plan, summary, record, modelWritten: true };
  } catch (error) {
    opts.signal?.throwIfAborted();
    if ((error as { code?: string })?.code === 'token-limit') throw error;
    return collected();
  }
}

const callIds = (message: ModelMessage) => Array.isArray(message.content) ? message.content.map(part => 'toolCallId' in part ? part.toolCallId : '').join() : '';
function sameMessage(a: ModelMessage | undefined, b: ModelMessage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.role !== b.role) return false;
  // Clearing an old tool output does not change which work the summary covers.
  return a.role === 'tool' ? callIds(a) === callIds(b) : JSON.stringify(a.content) === JSON.stringify(b.content);
}

/** Apply a summary to a history that may have grown since. Newer messages stay as they are. */
export function applyCompaction(messages: ModelMessage[], prepared: Prepared, base = messages): ModelMessage[] | undefined {
  const { plan } = prepared;
  if (messages.length < plan.keepFrom) return;
  for (let i = 0; i < plan.keepFrom; i++) if (!sameMessage(messages[i], base[i])) return;
  const context = [prepared.summary, prepared.record].filter(Boolean).join('\n\n');
  return [...plan.head, withContext(plan.request, context), ...messages.slice(plan.keepFrom)];
}

export async function compactHistory(messages: ModelMessage[], opts: CompactOptions): Promise<ModelMessage[]> {
  const prepared = await prepareCompaction(messages, opts);
  return (prepared && applyCompaction(messages, prepared)) ?? messages;
}

/**
 * A summary written before it is needed.
 * Cloud: start beside the running turn. Local: start only when the turn is
 * over, because one graphics card cannot answer and summarize at once.
 */
export class CompactionAhead {
  /** True while the local model still reads the compacted chat. */
  warming = false;
  private job?: { base: ModelMessage[]; controller: AbortController; promise: Promise<Prepared | undefined>; ready?: Prepared; settled: boolean };
  get running(): boolean { return !!this.job && !this.job.settled; }
  get ready(): boolean { return !!this.job?.ready; }

  /** warm lets a local model read the compacted chat while the user is still thinking. */
  start(messages: ModelMessage[], opts: Omit<CompactOptions, 'signal'>, warm?: (messages: ModelMessage[], signal: AbortSignal) => Promise<unknown>): void {
    if (this.job) return;
    const controller = new AbortController();
    const base = messages.slice();
    const promise = prepareCompaction(base, { ...opts, signal: controller.signal })
      .then(value => value?.modelWritten ? value : undefined)
      .catch(() => undefined);
    const job: NonNullable<CompactionAhead['job']> = { base, controller, settled: false, promise };
    this.warming = !!warm;
    void promise.then(value => {
      if (this.job !== job) return;
      job.ready = value;
      job.settled = true;
      const next = value && warm && applyCompaction(base, value);
      if (next) return warm(next, controller.signal);
    }).catch(() => undefined).finally(() => {
      if (this.job === job) this.warming = false;
    });
    this.job = job;
  }

  /** Swap now if the summary is ready. With wait, stay with a running one instead of starting over. */
  async take(messages: ModelMessage[], wait: boolean, signal?: AbortSignal): Promise<ModelMessage[] | undefined> {
    signal?.throwIfAborted();
    const job = this.job;
    if (!job || (!job.settled && !wait)) return;
    if (!job.settled) {
      const stop = () => { if (this.job === job) this.cancel(); };
      signal?.addEventListener('abort', stop, { once: true });
      try {
        await Promise.race([job.promise, new Promise<void>(resolve =>
          job.controller.signal.addEventListener('abort', () => resolve(), { once: true }))]);
      } finally {
        signal?.removeEventListener('abort', stop);
      }
      signal?.throwIfAborted();
    }
    if (this.job !== job) return;
    this.cancel();
    return job.ready && applyCompaction(messages, job.ready, job.base);
  }
  cancel(): void {
    const job = this.job;
    this.job = undefined;
    this.warming = false;
    job?.controller.abort();
  }
}
