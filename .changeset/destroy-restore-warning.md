---
"lgtmoose": patch
---

`lgtmoose destroy` now says, when the coworker is on and `coworker.restoreFromSnapshot` is set, that the next deploy rebuilds the coworker's database from that snapshot rather than starting it empty: rows written after the time the snapshot's data is from aren't in the new database, the rows of people forgotten after that time are back, and the coworker is paused until an admin runs `/coworker resume`. For an empty database instead, remove `restoreFromSnapshot` and `replaceRestoredDatabase` before the next deploy.
