# Notch 0.1.55

Long coding sessions now keep a compact record of the files you touched, commands you ran and recent errors. Local models can continue from that record without waiting for a separate summary. The IDE leaves an idle local model alone.

Cloud sessions can prepare a summary between turns. This can count toward provider usage, even if the next turn never needs it. Automations with a token limit skip background summaries and count any summary they request during a turn.

Changing models, stopping a turn or closing a session discards a pending summary. Newer messages stay in place. A large file list now fits within the space reserved for the record.

The bundled Notch CLI 0.8.5 shows page counts in model lists. Use the left and right arrows to change pages. A plus sign means the catalog has more results and has yet to report a final page.

This Windows x64 preview also updates file matching and runtime dependencies.
