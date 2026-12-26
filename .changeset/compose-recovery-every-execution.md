---
"lgtmoose": patch
---

On docker compose, a database error while a runner cleans up after a stopped one no longer leaves reviews stuck until the next restart, when another review of the same commit was dropped as a duplicate: the runner goes on with the others and tries again a minute later. When a newer push had already stopped a review and its runner then died, the batches it never started cost nothing against the spend caps, instead of staying at the estimate.
