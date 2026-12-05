---
"lgtmoose": patch
---

A run now claims the replies and `explain`s it answers, so two runs that prepare together on one pull request no longer both answer the same one. One another run took is left to it until that run ends: a run that's stopped or crashes frees what it took, and a retried prepare gets its own back. A review running beside a run answering replies now takes any that run hasn't, and its recheck leaves alone findings whose replies another run is still answering. Adds the `pending_replies.claimed_by` column (migration 0040).
