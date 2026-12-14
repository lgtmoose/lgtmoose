---
"lgtmoose": patch
---

`lgtmoose destroy` now says, when the coworker is on and `coworker.restoreFromSnapshot` is set, that the next deploy rebuilds the coworker's database from that snapshot rather than starting it empty, and pauses the coworker until an admin runs `/coworker resume`.
