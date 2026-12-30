import { z } from 'zod';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import { isLoopback } from '../providers/chat-endpoint.js';
import { findByokProvider, type ByokSpec } from '../providers/byok.js';
import type { LocalHardware } from '../providers/local-models.js';

export const teamLayouts = [2, 4, 6, 9, 12] as const;
const money = z.number().positive().max(1_000_000);
export const teamLimits = z.object({
  parallel: z.number().int().min(1).max(12).default(3),
  calls: z.number().int().min(1).max(1000).default(24),
  dollars: money.optional(),
}).strict();
export const teamTask = z.object({
  model: z.string().trim().min(1).max(512),
  prompt: z.string().trim().min(1).max(32_000),
  planner: z.string().trim().min(1).max(512).optional(),
  plan: z.string().trim().min(1).max(12_000).optional(),
  edit: z.boolean().default(false),
  allowCloud: z.boolean().default(false),
  calls: z.number().int().min(1).max(100).default(6),
  dollars: money.optional(),
  rate: money.optional(),
}).strict();
export type TeamLimits = z.input<typeof teamLimits>;
export type TeamTask = z.input<typeof teamTask>;
export type TeamUsage = { calls: number; reserved: number };

export function localRoute(spec: ByokSpec) {
  const { provider, model } = spec;
  if (provider === 'mlx' || provider === 'colibri' || provider === 'strata') return true;
  if (!['ollama', 'ollama-anthropic', '__custom__', 'lmstudio', 'vllm'].includes(provider)) return false;
  if (/(:|-|\.)cloud(?:$|:)/i.test(model ?? '')) return false;
  return isLoopback(spec.baseUrl ?? findByokProvider(provider)?.baseUrl ?? '');
}

const MiB = 2 ** 20;
/** Reserve headroom for the host and the file/tool context of every active session.
 * Inference stays single-slot independently of this limit, including unified memory GPUs. */
export function teamCapacity(hardware: LocalHardware, requested: number) {
  const free = Math.min(hardware.availableMemory, hardware.totalMemory);
  return Math.min(requested, Math.max(1, Math.floor((free - 512 * MiB) / (256 * MiB))));
}

export function assertLocalCapacity(hardware: LocalHardware) {
  const dedicated = hardware.appleSilicon ? 0 : hardware.availableVram;
  if (hardware.availableMemory < 256 * MiB || hardware.availableMemory + dedicated < 512 * MiB) {
    throw new Error('Free memory before starting a local worker. No cloud fallback was started.');
  }
}

/** Charge the shared counters before every SDK request, including compaction and retries.
 * A user-supplied upper rate reserves for serialized prompt bytes plus the output ceiling.
 * It is an estimate, not a provider billing limit. Failed requests retain the reservation. */
export function budgetModel(model: LanguageModel, task: z.output<typeof teamTask>, limits: z.output<typeof teamLimits>,
  worker: TeamUsage, team: TeamUsage) {
  if (typeof model === 'string' || model.specificationVersion !== 'v4') throw new Error('Use a supported provider model.');
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      if (worker.calls >= task.calls || team.calls >= limits.calls) throw new Error('Cloud request limit reached.');
      const maxOutputTokens = Math.min(params.maxOutputTokens ?? 2048, 4096);
      const tokens = Buffer.byteLength(JSON.stringify([params.prompt, params.tools])) + 512 + maxOutputTokens;
      const cost = tokens * (task.rate ?? 0) / 1_000_000;
      if ((task.dollars || limits.dollars) && !task.rate) throw new Error('Enter a price per million tokens to use a dollar limit.');
      if (worker.reserved + cost > (task.dollars ?? Infinity) || team.reserved + cost > (limits.dollars ?? Infinity)) {
        throw new Error('The next request would exceed the estimated cloud budget.');
      }
      for (const account of [worker, team]) {
        account.calls++;
        account.reserved += cost;
      }
      return { ...params, maxOutputTokens };
    },
  } });
}
