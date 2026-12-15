---
"lgtmoose": patch
---

`lgtmoose destroy` now warns, while `coworker.restoreFromSnapshot` is set, that the next deploy with the coworker on rebuilds the coworker's database from that snapshot instead of starting it empty: rows written since the time the snapshot's data is from aren't in the new database, people forgotten or removed since then are back, and the deploy pauses the coworker until an admin runs `/coworker resume`. Unless you mean to restore, remove `restoreFromSnapshot` and `replaceRestoredDatabase` before that deploy; to restore, read After the restore in docs/coworker-restore.md and keep the snapshot while `restoreFromSnapshot` names it.
