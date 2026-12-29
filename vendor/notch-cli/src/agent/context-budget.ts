/** Token estimates include message framing; provider counts remain the UI's source of truth. */
export function estimateTextTokens(text: string): number {
  if (!/[^\x00-\x7F]/.test(text)) return Math.ceil(text.length / 3);
  let nonAscii = 0;
  // Avoid allocating an iterator string for each non-ASCII code point.
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit <= 127) continue;
    nonAscii++;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  return Math.ceil((text.length - nonAscii) / 3 + nonAscii);
}

export function contextBudget(window: number, overhead = 0, outputLimit?: number) {
  if (!Number.isSafeInteger(window) || window < 2048) throw new Error('Context must be at least 2,048 tokens.');
  const safety = Math.max(256, Math.ceil(window * 0.05));
  const available = window - overhead - safety;
  const output = Math.min(outputLimit ?? 4096, Math.max(512, Math.floor(window / 4)), Math.max(512, available - Math.max(512, Math.floor(window / 8))));
  const history = window - overhead - output - safety;
  if (history < 512) throw new Error('Instructions and tool definitions leave too little context. Increase the context limit or reduce project instructions.');
  return { output, history, compactAt: Math.floor(history * 0.8) };
}

/** Only hardware-validated choices may enlarge an automatic desktop context. */
export function fitContextWindow(window: number, overhead: number, outputLimit?: number, choices: number[] = [], historyTokens = 0) {
  let valid: number | undefined, failure: unknown;
  for (const next of [window, ...[...new Set(choices)].filter(n => Number.isSafeInteger(n) && n > window).sort((a, b) => a - b)]) {
    try {
      const budget = contextBudget(next, overhead, outputLimit);
      valid = next;
      if (historyTokens < budget.compactAt) return next;
    } catch (error) { failure = error; }
  }
  if (valid !== undefined) return valid;
  throw failure;
}
