/**
 * Notch CLI — Model Provider
 *
 * Connects directly to the selected local runtime or user-configured provider,
 * with transparent passthrough to any OpenAI-compatible BYOK endpoint when
 * the model field looks like `<provider>:<model>` (or `config.byokProvider`
 * is set).
 *
 * Copyright 2026 Driftrail. Apache-2.0.
 */

import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import type { ModelConfig, NotchModelId, NotchModelInfo } from './types.js';
import {
  isByokRef,
  parseByokRef,
  resolveByokModel,
  validateByokConfig,
} from './byok.js';
import {
  shouldRouteViaPiAi,
  resolveModelViaPiAi,
  piAiMode,
  recordShadowCost,
  registerShadowContext,
  type PiAiModelHandle,
} from './pi-ai-adapter.js';

/** Thrown when the configured backend has no API key (Notch or BYOK). */
export class MissingApiKeyError extends Error {
  /** Which flow caused this error (informs the onboarding message). */
  public readonly flow: 'notch' | 'byok';
  /** Env var name the user can set to fix it. */
  public readonly envVar: string;
  /** Human-friendly provider label (e.g. "OpenRouter"). */
  public readonly providerLabel: string;

  constructor(opts?: { flow?: 'notch' | 'byok'; envVar?: string; providerLabel?: string }) {
    const flow = opts?.flow ?? 'notch';
    const envVar = opts?.envVar ?? 'NOTCH_API_KEY';
    const providerLabel = opts?.providerLabel ?? 'Notch';
    super(`${envVar} is not set (${providerLabel})`);
    this.name = 'MissingApiKeyError';
    this.flow = flow;
    this.envVar = envVar;
    this.providerLabel = providerLabel;
  }
}

// ---------------------------------------------------------------------------
// Notch Model Catalog
// ---------------------------------------------------------------------------

export const MODEL_CATALOG: Partial<Record<NotchModelId, NotchModelInfo>> = {};

export function assertDirectEndpoint(value?: string): void {
  if (!value) return;
  const host = new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase();
  if (host === 'freesyntax.dev' || host.endsWith('.freesyntax.dev') || (host.startsWith('acemagnifique--notch-serve-') && host.endsWith('.modal.run'))) {
    throw new Error('This saved endpoint belongs to the retired hosted service. Choose a local model with notch models or configure your own provider with notch setup.');
  }
}

/** All valid Notch model IDs (BYOK refs are NOT in this list). */
export const MODEL_IDS = Object.keys(MODEL_CATALOG) as NotchModelId[];

/** Check if a string is a valid Notch model ID */
export function isValidModel(id: string): id is NotchModelId {
  return id in MODEL_CATALOG;
}

/**
 * Heuristic: does this model accept image content blocks?
 *
 * Local and custom models use their verified provider capability metadata.
 * - `openai:*` (gpt-4o family), `anthropic:*` (Claude 4+), `google:*`
 *   (Gemini 2/3+), `together:*` (Llama 4-class) accept images.
 * - `openrouter:*` routes to arbitrary models, so only known multimodal
 *   OpenRouter model ids are treated as image-capable.
 * - `groq:*` currently serves text-only models — return false.
 *
 * This check is used to gate image attachments before we send a request.
 */
export function modelSupportsImages(modelId: string): boolean {
  if (!modelId) return false;
  const lowerModelId = modelId.toLowerCase();
  // Notch catalog — all entries are vision-capable per the deploy notes.
  if (modelId in MODEL_CATALOG) return true;

  // Provider-prefixed IDs (openai/gpt-4o, anthropic/claude-4.7, etc.)
  const ref = isByokRef(lowerModelId) ? parseByokRef(lowerModelId) : null;
  const prefix = ref?.provider ?? '';
  switch (prefix) {
    case 'openai':
    case 'anthropic':
    case 'google':
    case 'together':
      return true;
    case 'openrouter':
      return openRouterModelSupportsImages(ref?.model ?? '');
    case 'groq':
      return false;
    default:
      return false;
  }
}

function openRouterModelSupportsImages(upstreamModelId: string): boolean {
  return [
    'openai/gpt-5.3-codex',
    'openai/gpt-5.2-codex',
    'openai/gpt-5.1-codex',
    'openai/gpt-5-codex',
    'anthropic/claude-sonnet-4.6',
    'anthropic/claude-sonnet-4.5',
    'anthropic/claude-sonnet-4',
    'moonshotai/kimi-k2.6',
    'moonshotai/kimi-k2.5',
    '~anthropic/claude-sonnet-latest',
    '~moonshotai/kimi-latest',
  ].some((id) => upstreamModelId === id || upstreamModelId.startsWith(`${id}:`));
}

/**
 * Resolve a ModelConfig into a ready-to-use LanguageModel instance.
 *
 * Routing:
 *   - `config.byokProvider` set     -> BYOK
 *   - `config.model` has a `:`      -> BYOK (parsed from ref)
 *   - A bare model requires an explicit user-supplied endpoint.
 *
 * Explicit custom endpoint resolution:
 *   1. Explicit config.baseUrl
 *   2. NOTCH_BASE_URL env var
 * No first-party hosted endpoint is selected implicitly.
 */
export function resolveModel(config: ModelConfig): LanguageModel {
  assertDirectEndpoint(config.baseUrl ?? process.env.NOTCH_BASE_URL);
  // BYOK path — explicit provider field wins.
  if (config.byokProvider) {
    const resolved = resolveByokModel({
      provider: config.byokProvider,
      model: typeof config.model === 'string' && config.model.length > 0 ? config.model : undefined,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      headers: { ...config.headers, ...config.byokHeaders },
      apiShape: config.byokApiShape,
      contextWindow: config.contextWindow,
      nativeContextWindow: config.nativeContextWindow,
      maxOutputTokens: config.maxOutputTokens,
      ollamaBatch: config.ollamaBatch,
      ollamaKeepAlive: config.ollamaKeepAlive,
      fallbacks: config.fallbacks,
    });
    firePiAiShadowProbe(config, resolved.model);
    return resolved.model;
  }

  // BYOK path — `<provider>:<model>` ref in config.model.
  if (typeof config.model === 'string' && isByokRef(config.model)) {
    const { provider, model } = parseByokRef(config.model);
    const resolved = resolveByokModel({
      provider,
      model,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      headers: { ...config.headers, ...config.byokHeaders },
      apiShape: config.byokApiShape,
      contextWindow: config.contextWindow,
      nativeContextWindow: config.nativeContextWindow,
      maxOutputTokens: config.maxOutputTokens,
      ollamaBatch: config.ollamaBatch,
      ollamaKeepAlive: config.ollamaKeepAlive,
      fallbacks: config.fallbacks,
    });
    firePiAiShadowProbe(config, resolved.model);
    return resolved.model;
  }

  const baseUrl = config.baseUrl ?? process.env.NOTCH_BASE_URL;
  if (!baseUrl) throw new Error('Hosted Notch models are retired. Run notch models for a local model or notch setup for your own provider.');
  return createOpenAI({ apiKey: config.apiKey ?? process.env.NOTCH_API_KEY ?? 'not-needed', baseURL: baseUrl, headers: config.headers }).chat(config.model as string) as LanguageModel;
}

/**
 * Validate that the configured backend (Notch or BYOK) is reachable.
 *
 * Configured local runtimes are probed directly; hosted providers use their own credentials.
 * BYOK:  just sanity-checks base URL + API key presence (most providers
 *        don't expose a consistent health endpoint, and hitting
 *        `/models` would burn rate limit on every `/status` call).
 */
export async function validateConfig(config: ModelConfig): Promise<{ ok: boolean; error?: string }> {
  if (config.byokProvider === 'colibri' || (isByokRef(config.model) && parseByokRef(config.model).provider === 'colibri')) config.colibriAutoContext ??= config.contextWindow === undefined;
  if (config.byokProvider === 'strata' || (isByokRef(config.model) && parseByokRef(config.model).provider === 'strata')) config.strataAutoContext ??= config.contextWindow === undefined;
  try { assertDirectEndpoint(config.baseUrl ?? process.env.NOTCH_BASE_URL); }
  catch (error) { return {ok:false,error:(error as Error).message}; }
  // BYOK branch.
  if (config.byokProvider) {
    const checked = await validateByokConfig({
      provider: config.byokProvider,
      model: typeof config.model === 'string' && config.model.length > 0 ? config.model : undefined,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      headers: { ...config.headers, ...config.byokHeaders },
      apiShape: config.byokApiShape,
    });
    if (checked.ok && checked.contextWindow) { config.nativeContextWindow = checked.contextWindow; config.contextWindow = Math.min(config.contextWindow ?? (config.byokProvider === 'openrouter' ? 32768 : config.byokProvider === 'colibri' ? 16384 : 8192), checked.contextWindow); }
    if (checked.ok && checked.maxOutputTokens) config.maxOutputTokens = checked.maxOutputTokens;
    return checked;
  }
  if (typeof config.model === 'string' && isByokRef(config.model)) {
    const { provider, model } = parseByokRef(config.model);
    const checked = await validateByokConfig({
      provider,
      model,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      headers: { ...config.headers, ...config.byokHeaders },
      apiShape: config.byokApiShape,
    });
    if (checked.ok && checked.contextWindow) { config.nativeContextWindow = checked.contextWindow; config.contextWindow = Math.min(config.contextWindow ?? (provider === 'openrouter' ? 32768 : provider === 'colibri' ? 16384 : 8192), checked.contextWindow); }
    if (checked.ok && checked.maxOutputTokens) config.maxOutputTokens = checked.maxOutputTokens;
    return checked;
  }

  return validateByokConfig({provider:'custom',model:config.model,baseUrl:config.baseUrl ?? process.env.NOTCH_BASE_URL,apiKey:config.apiKey ?? process.env.NOTCH_API_KEY,headers:config.headers});
}

// ---------------------------------------------------------------------------
// pi-ai Phase 1 shadow probe (see pi-mono-integration-plan.md §4 Phase 1)
// ---------------------------------------------------------------------------

/**
 * Fire-and-forget probe. When NOTCH_USE_PI_AI=1, attempts to resolve the
 * same BYOK config through pi-ai and logs the outcome to ~/.notch/pi-ai-shadow.jsonl.
 * MUST NOT throw, MUST NOT block the real request, MUST NOT affect the
 * returned LanguageModel. Any failure is swallowed so the flag is safe
 * to enable in production for shadow-mode cost validation.
 */
function firePiAiShadowProbe(config: ModelConfig, resolvedModel: LanguageModel): void {
  if (piAiMode() === 'off') return;
  if (!shouldRouteViaPiAi(config)) return;

  // Register the shadow context synchronously so loop.ts can look up usage
  // later even if the async resolve probe below is still in flight.
  const provider = extractByokProvider(config);
  const modelId = typeof config.model === 'string' ? config.model : 'unknown';
  if (provider) {
    registerShadowContext(resolvedModel as unknown as object, {
      provider,
      modelId,
      config,
    });
  }

  // Run the resolve probe async; do not await. Errors self-swallow.
  void (async () => {
    let handle: PiAiModelHandle | null = null;
    let error: string | null = null;
    try {
      handle = await resolveModelViaPiAi(config);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    await recordShadowCost({
      requestId: `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      provider: handle?.piAiProvider ?? provider ?? 'unknown',
      modelId: handle?.modelId ?? modelId,
      inputTokens: 0, // real counts come from loop.ts via recordShadowUsage
      outputTokens: 0,
      piAiCostUsd: null,
      stripeChargeUsd: null,
      timestamp: Date.now(),
      ...(error ? { error } : {}),
    });
  })();
}

function extractByokProvider(config: ModelConfig): string | undefined {
  if (config.byokProvider) return config.byokProvider;
  if (typeof config.model === 'string' && isByokRef(config.model)) {
    return parseByokRef(config.model).provider;
  }
  return undefined;
}

// Re-export BYOK helpers so callers can pull from a single surface.
export {
  findByokProvider,
  listByokProviders,
  isByokRef,
  parseByokRef,
  resolveByokModel,
  validateByokConfig,
  ByokMissingApiKeyError,
  ByokMissingBaseUrlError,
  BUILTIN_BYOK_PROVIDERS,
} from './byok.js';
export type { ByokProvider, ByokSpec, ApiShape } from './byok.js';
