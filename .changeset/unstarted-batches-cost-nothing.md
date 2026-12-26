---
"lgtmoose": patch
---

On docker compose, a review stopped by a newer push no longer counts the batches it never started against the spend caps. On AWS, the same goes for a review whose prepare step finished but timed out before it could report.
