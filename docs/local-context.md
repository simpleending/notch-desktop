# Local model context under pressure

Keep the original messages in the session and make a smaller, temporary list for the outgoing model request. The fast path runs entirely in TypeScript inside the existing agent loop. Both applications carry the same implementation in their own version of the CLI core. No extra process, network request, tokenizer download or native dependency is needed.

## Request policy

1. Reserve output, safety, system and tool-schema space using the current context policy. Respect the running correction from measured provider usage. When estimated history reaches 80% of its remaining allowance, consider shrinking the request.
2. The local path covers Ollama, Ollama Anthropic, MLX, Colibri, Strata and loopback Chat Completions endpoints. The selected provider and endpoint determine which path runs.
3. Consider only prior turns. Fold repeated successful text output from read, grep or glob into references to the newest matching output of the same tool. Keep message order, user text, call and result IDs, tool metadata, errors and the entire active turn. Leave structured, non-text outputs alone.
4. If identical copies alone do not fit, retain the beginning and end of older long reads and mark the omitted middle. Only use this view if it passes the estimate. It is intentionally lossy on the wire. A later read can see a newer disk state. The session keeps the unabridged originals when this path succeeds.
5. When the preview still exceeds the budget, the desktop can grow an automatic local window first. Old tool output is cleared only if doing so will free enough space. Otherwise Notch keeps the current request, recent tool rounds and a bounded record of previous requests, files, commands and recent errors. A single oversized request may still require a larger window.
6. The first successful projection is reused for the initial step. Following steps recompute from history. Provider usage correction uses the messages actually submitted. The common ASCII estimate has a fast path with equivalent counting for multilingual inputs.
7. Under pressure, local turns use the record immediately. The CLI can also prepare a summary between turns. The desktop leaves idle models alone. Cloud sessions can request a summary once history reaches 65% and use it at 80%. A provider can charge for this request even if the summary is discarded. Token-limited desktop automations count summary usage and skip background summaries.

## Tool definitions in local read-only mode

The local agent drops tool definitions that the read-only execution guard would always reject. The check uses the registered built-in object and the existing access policy. Plugin names alone never qualify. If a plugin shadows a built-in name, the blocked name stays out of the request. The execution guard still runs independently. Approval mode, full access and non-local providers retain their existing tool lists.

Tool definitions consume context even before the first file read. After building the desktop core, run `node --test tests/local-projection.test.mjs` to verify tool selection, context sizing and transcript preservation.

## Checking the history budget

For local requests, the planner first adds the lengths of tool outputs. With this estimator, three UTF-16 units of raw output cost at least one estimated token. If the result is close enough for non-ASCII weighting to matter, a second pass counts the extra weight conservatively. When either check proves the threshold has been reached, the planner can skip serializing the original history. It always measures the smaller request before using it. The fallback still receives the exact original estimate if the smaller request cannot fit.

For JSON-compatible model messages, counting the serialized array without its outer brackets gives the same weight as counting each serialized message separated by a newline. Each comma and each newline costs one ASCII unit. This avoids constructing a set of intermediate strings before joining them. The provider usage correction still applies.

## Reproduce

From the package directory, with development dependencies installed, run `node scripts/benchmark-local-context.mjs`. The desktop copy resolves its vendored TypeScript core. Compare estimated history tokens, not billed input tokens. Run the local projection test alongside the normal suite to exercise the actual model dispatch with a synthetic adapter.

The following measurements cover the first version, before the tool-length check. On Windows x64 with Node 24.14.0, the microbenchmark used 35 warmups and 300 samples for each case. Times below include estimating and selecting the request. They exclude network, model generation, tokenization by the runtime, UI, and any fallback. The old comparator in the script measures estimation alone. All timings are milliseconds.

| Synthetic history | Original estimate | Request estimate | CLI median / p95 | IDE median / p95 |
|---|---:|---:|---:|---:|
| Short | 28 | 28 | 0.0009 / 0.0021 | 0.0005 / 0.0011 |
| Five identical reads | 8,881 | 2,259 | 0.0648 / 0.0813 | 0.0631 / 0.0789 |
| Eight different reads | 9,409 | 3,143 | 0.0797 / 0.0882 | 0.0726 / 0.1105 |
| Forty repeated reads | 84,218 | 6,660 | 0.5137 / 0.7312 | 0.3088 / 0.5537 |

The desktop regression with five reads requested 16,384 slots before this change. The new path stayed at 8,192 and completed one mocked model request. A second regression extends the conversation beyond the old 50-message sweep and verifies the original output survives. The CLI's failing baseline made an extra summary request before answering. Both checks use synthetic replies. This is evidence for request size and control flow only.

## Limits and follow-up

Some inference engines reserve a fixed key/value cache at model load. Sending fewer tokens can reduce prefill without reducing allocated VRAM. Reducing the requested context can help when the backend sizes its cache dynamically. Profile actual allocation, latency and answer quality for each runner and GPU before setting user-facing memory expectations. The measured CPU path is already sub-millisecond on these fixtures, so a Rust bridge has no demonstrated benefit here. Reconsider it if realistic profiles show sustained CPU cost in tokenization or history scanning.
