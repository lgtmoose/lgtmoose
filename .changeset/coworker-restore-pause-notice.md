---
"lgtmoose": patch
---

Coworker: when a deploy pauses the coworker on a database restored from a snapshot, it now posts a line to `coworker.alertChannel`, naming the snapshot and `/coworker resume`. A post that fails is only logged, and the deploy goes on.
