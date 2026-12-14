---
"lgtmoose": patch
---

`lgtmoose destroy` now says, when the coworker is on and `coworker.restoreFromSnapshot` is set, that the next deploy rebuilds the coworker's database from that snapshot rather than starting it empty: rows written since the snapshot was taken aren't in it, the rows of people forgotten since then are back, and the coworker is paused until an admin runs `/coworker resume`. For an empty one, remove `restoreFromSnapshot` and `replaceRestoredDatabase` before deploying.
