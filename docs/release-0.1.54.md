# Notch Desktop 0.1.54 release candidate

## What changed

- The chat footer shows the model, output tokens, time to first output, response time and streaming speed when the provider supplies enough information. Times cover the final completed generation step. The tooltip distinguishes it from total turn time.
- Existing response actions and chat history keep working. The footer wraps in narrow windows and checks saved measurements before displaying them.
- The desktop and Notch CLI 0.7.38 share the same measurement rules. The CLI keeps piped output and JSONL unchanged. In a terminal, use `--no-response-metrics` to hide the summary.
- Interrupted streams, duplicate finish events and late usage reports are handled more reliably. A cancelled response has no completed measurements.
- Read-only requests to supported local models omit unavailable tools. The browser input limit stays at 8,000 characters without making the model expand an oversized grammar.
- A failed `node --test` check stays visible until it passes. Windows task checkouts use shorter paths and ask Git for repository details once.
- Children started through the desktop CLI bridge use Node mode even when a Node caller supplies the Electron executable.
- Preview profiles remain separate from installed shortcuts, notifications and the main Windows profile. Estimating the length of a multilingual conversation takes less CPU time and preserves the previous token count.

## Windows release checks

Install the locked dependencies on a clean Windows builder. Verify that the resolved `@freesyntax/notch-cli` version is exactly 0.7.38 and that its npm integrity matches the lockfile. Check the embedded CLI version, working messages, hardware helper and notices after packaging.

Run the packaged app in a disposable Windows profile. Check approval, editing, undo after reopening, model selection, a failing test, cancellation and narrow-window response measurements. Verify the installer, upgrade and rollback paths, then verify the release artifacts before distribution. The desktop engine and CLI bridge checks alone do not qualify an installer.
