---
"lgtmoose": patch
---

On docker compose, when a runner stops or restarts in the middle of a review, the batches that review never started cost nothing once the reconciler settles it, 6 hours after it began. They used to stay counted against the spend caps at the estimate. A runner that was only slow or cut off starts no more sandboxes for a review another runner has taken over.
