# Per-response inference metrics

The native chat footer shows a model badge, output tokens, time to first token (TTFT), model response time and output tokens per second above the existing message actions. Nothing new is sent to analytics or to an external service.

The measurements belong to the **final completed generation request of this response**. Do not sum tool rounds, compression or retry attempts and call that the final answer's speed. The clock's description also includes whole-turn elapsed time, which can include tools, other rounds and retries.

- The model ID comes from the served request's SDK response, not the currently selected model picker.
- Tokens are provider-reported output usage, not a word count or a guessed tokenizer count. Depending on provider, output usage can include reasoning tokens. Some OpenAI-compatible adapters turn a missing count into zero: zero is displayed only when a native receipt confirms it.
- TTFT measures the first **observed output** at the inference client. This can be reasoning, a tool call, or text; it does not measure screen paint.
- The clock is model response duration. The gauge is the SDK's post-first-output throughput in output tokens per second, not tokens divided by the entire agent turn.
- We require evidence of multiple generated chunks for streaming-only measurements. Buffered, non-streaming and single-chunk replies omit TTFT and streaming speed; missing counts are omitted, not inferred. Failed and cancelled work gets no completed-response measurements. On retries only the successful final attempt is eligible.
- The existing result codec, turn projection and transcript history carry a tiny additive payload. Old responses are not retroactively assigned stats. Restored measurement metadata is revalidated before rendering; malformed model labels, negative counts, and contradictory measurements are omitted. The action row, copy behavior, and contents sent to subsequent model requests are unchanged.

## Verification

`node --test tests/response-metrics.test.mjs tests/response-metrics-boundary.test.mjs` exercises real SDK stream handling with offline provider fixtures as well as isolated edge cases including retry, absent metadata, cancellation, failures, and native Ollama missing vs explicit zero counts.

`node scripts/verify-response-metrics.mjs <candidate-Notch.exe> <evidence-directory>` exercises the actual Windows workbench, composer, streaming and completion events, restored chat after restart, the actions and narrow widths in a fresh test profile. The provider is a synthetic offline fixture: its times demonstrate functioning instrumentation, not hardware performance. Run only on a disposable candidate; this does not release or update a user's installed application.

The offline checks additionally cover OpenRouter's usage-only frame after the finish reason, duplicate finish events, missing usage, truncation, network failure and cancellation. The pinned 3.1.0 SDK had an unobserved rejection when cancelling an aborted transport. A narrow idempotent dependency patch returns and handles the cleanup promise without converting a failed model request into success; the genuine loopback HTTP test verifies this. Both desktop packaging paths apply the same patch to their staged dependencies.
