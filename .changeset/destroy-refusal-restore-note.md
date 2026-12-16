---
"lgtmoose": patch
---

`lgtmoose destroy`'s refusal for a coworker stack left after `coworker.enabled` was turned off now says, while `coworker.restoreFromSnapshot` is set, that the next deploy with the coworker on rebuilds its database from that snapshot and pauses it, as destroy's end does.
