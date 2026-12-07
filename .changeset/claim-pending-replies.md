---
"lgtmoose": patch
---

A run now claims the replies and `explain`s it answers, so two runs that prepare together on one pull request no longer both answer the same one. Takes of one pull request run one at a time. One another run took is left to it until that run is done: its post ends (freeing what it left unanswered), it fails or is stopped, or it started 6 hours ago and is stuck running. A retried prepare gets its own back, and a post's retries keep its claims. A newer reply on a finding another run is still answering waits for that run, and a run acts on a judged reply or answers an explain only while it still holds it. A review running beside a run answering replies now takes any that run hasn't, and its recheck leaves alone findings whose replies another run is still answering. Adds the `pending_replies.claimed_by` column (migration 0040).

Deploying: runs for replies or `explain` in flight at deploy claimed nothing, so a review started beside one just after the deploy may answer the same replies. Let in-flight conversation runs finish before deploying.
