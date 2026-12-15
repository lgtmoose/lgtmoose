---
"lgtmoose": patch
---

`lgtmoose destroy` now warns, while `coworker.restoreFromSnapshot` is set, that the next deploy with the coworker on rebuilds the coworker's database from that snapshot instead of starting it empty: rows written since the time the snapshot's data is from aren't in the new database; the rows of people forgotten since then are back, as are people removed from the people list since then; the deploy pauses the coworker until an admin runs `/coworker resume`; and, because the coworker's function logs are deleted whenever its stack is, the forget and channel log lines needed to redo changes made since then are gone unless someone saved them, and people list changes were never logged. Unless you mean to restore, remove `restoreFromSnapshot` and `replaceRestoredDatabase` before that deploy; to restore, read After the restore in docs/coworker-restore.md and keep the snapshot while `restoreFromSnapshot` names it.
