---
"lgtmoose": patch
---

On docker compose, one short database error while the runner checks whether a review was stopped no longer ends the review: the check is tried again after 10 and then 20 seconds.
