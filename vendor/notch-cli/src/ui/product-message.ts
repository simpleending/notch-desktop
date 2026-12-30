const messages: Record<string, string> = {
  EACCES: 'Access was denied. Check your permissions and try again.',
  EPERM: 'This action is not permitted. Check your permissions and try again.',
  ENOENT: 'The required file or program could not be found. Check that it exists and try again.',
  ENOSPC: 'There is not enough disk space. Free some space and try again.',
  EROFS: 'This location is read-only. Choose a writable location.',
  EBUSY: 'The file is in use. Close it in other programs and try again.',
  ECONNREFUSED: 'The service could not be reached. Check that it is running and try again.',
  ECONNRESET: 'The connection was interrupted. Check your connection and try again.',
  ENOTFOUND: 'The server could not be found. Check the address and your connection.',
  EAI_AGAIN: 'The server address could not be resolved. Check your connection and try again.',
  ETIMEDOUT: 'The connection timed out. Check your connection and try again.',
  ABORT_ERR: 'The action was cancelled.',
};

/** Human product messages only. Never format source, model responses, tool results, or JSON events. */
export function productMessage(value: unknown, fallback = 'This action could not be completed. Try again.'): string {
  const error = value && typeof value === 'object' ? value as { message?: unknown; code?: unknown; statusCode?: unknown; status?: unknown; stdout?: unknown; stderr?: unknown } : undefined;
  const original = typeof value === 'string' ? value : typeof error?.message === 'string' ? error.message : '';
  // Child-process diagnostics are terminal output, including compiler errors and Git hook output.
  if (error && (error.stdout != null || error.stderr != null) && original) return original;
  const text = original.trim().replace(/^(?:Error:\s*)+/u, '');
  const code = typeof error?.code === 'string' ? error.code : text.match(/^(?:Error:\s*)?([A-Z][A-Z0-9_]+)(?=$|[:\s])/u)?.[1];
  if (code && Object.hasOwn(messages, code)) return messages[code]!;
  const status = Number(error?.statusCode ?? error?.status);
  if (status === 401 || status === 403) return 'The service denied access. Check your API key or sign in again.';
  if (status === 429) return 'The service usage limit has been reached. Wait a moment or check your provider account.';
  if (/^Failed to parse input at pos \d+:\s*<tool_call>/iu.test(text)) {
    return 'The model returned an invalid tool call. Ask it to try one action at a time.';
  }
  if (status >= 500 && status < 600) return 'The service is temporarily unavailable. Try again shortly.';
  if (/^(?:fetch failed|Failed to fetch|NetworkError when attempting to fetch resource\.?)$/iu.test(text)) return 'The service could not be reached. Check your connection and try again.';
  if (/^(?:AbortError|The operation was aborted\.?|The user aborted a request\.?)$/iu.test(text)) return messages.ABORT_ERR!;
  if (!text || /^(?:undefined|null|\[object Object\])$/u.test(text)
    || /^[A-Z][A-Z0-9_:-]{2,}$/u.test(text)
    || /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/u.test(text)
    || /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z]+(?:[A-Z][a-z0-9]*)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/u.test(text)
    || /^(?:settings|nav|chatSession|workspace|common|error)\.[\w.-]+$/u.test(text)
    || /\b(?:TypeError|ReferenceError|SyntaxError|RangeError):|\n\s*at\s|^\s*[{[]|:\s*\{\s*"|^\p{Script=Han}/u.test(text)
    || /No handler registered for|Cannot (?:read|set) properties of (?:undefined|null)|\bis not (?:a function|defined)\b/u.test(text)) return fallback;
  // Only diagnostic tokens are rejected; identifiers inside paths and actionable English stay intact.
  const identifiers = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'HF_TOKEN', 'OPENROUTER_API_KEY', 'TAVILY_API_KEY', 'NOTCH_API_KEY', 'NOTCH_BASE_URL', 'NOTCH_AUTO_UPDATE', 'NOTCH_UPDATE_CHANNEL', 'OLLAMA_API_KEY', 'OLLAMA_HOST', 'NODE_ENV', 'CUDA_VISIBLE_DEVICES', 'CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN', 'CURSOR_ORIGIN_ENDPOINT', 'ORIGIN_BIN_DIR', 'ORIGIN_INSTALL_DIR']);
  const diagnostics = text.replace(/(?:[A-Za-z]:[\\/]|\.\.?[\\/]|\/)[^\s"'<>]+|\b[\w-]+\.[\w.-]+/gu, '');
  if ((diagnostics.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/gu) ?? []).some(token => !identifiers.has(token))) return fallback;
  return text;
}
