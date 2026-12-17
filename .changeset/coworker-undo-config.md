---
"lgtmoose": patch
---

A `coworker.writes.allow` entry can now name an `undo` tool, from the same source, that undoes the write with the same arguments. `coworker.writes.undoMinutes` (1 to 60, default 10) sets how long after a write runs it may be undone. The config is refused when the undo tool is the write itself, comes from another source, isn't in `allowedTools`, or isn't a write for everyone who may ask for the write. Nothing offers Undo yet.
