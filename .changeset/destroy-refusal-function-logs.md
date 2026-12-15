---
"lgtmoose": patch
---

When `lgtmoose destroy` refuses because the coworker is off but its stack is left, it now warns, while `coworker.restoreFromSnapshot` is set, that deleting that stack by hand also deletes the function logs, so their forget and channel lines must be saved first, as step 1 of the restore runbook says.
