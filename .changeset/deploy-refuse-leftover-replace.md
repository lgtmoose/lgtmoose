---
"lgtmoose": patch
---

`lgtmoose deploy` refuses a coworker config whose `replaceRestoredDatabase` is the same as `restoreFromSnapshot`. Such a deploy replaces nothing, and the confirmation left behind would let a later deploy replace the restored database without asking. Remove `replaceRestoredDatabase` and deploy again.
