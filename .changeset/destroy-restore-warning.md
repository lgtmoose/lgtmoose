---
"lgtmoose": patch
---

`lgtmoose destroy` now says, while `coworker.restoreFromSnapshot` is set, that the next deploy with the coworker on, whether it is on now or turned on later, rebuilds the coworker's database from that snapshot rather than starting it empty. Rows written after the time the snapshot's data is from aren't in it, the rows of people forgotten since then are back, as are people removed from the people list since then, and the coworker is paused until an admin runs `/coworker resume`. The forget and channel lines for redoing those changes went with the coworker's function logs unless someone saved them, and people list changes were never logged. Unless you mean to restore, remove `restoreFromSnapshot` and `replaceRestoredDatabase` before that deploy for an empty database. To restore, read After the restore in the runbook.
