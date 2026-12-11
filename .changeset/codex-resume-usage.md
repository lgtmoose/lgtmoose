---
"lgtmoose": patch
---

Codex: a batch resumed to repair its answer counts its usage once (NIC-1607). Codex reports a thread's running total, and `codex exec resume` starts from the saved session's total, so the repair run's usage already includes the first run. Adding both counted the first run twice in the cost estimate and usage line.
