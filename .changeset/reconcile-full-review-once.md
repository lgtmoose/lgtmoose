---
"lgtmoose": patch
---

The reconciler no longer queues the full review the approval gate waits for again every sweep once the dispatcher has recorded an execution for it. Before, when that review ended before it planned (turned away for CI, a spend cap or access, or failed while cloning) and a later run at the same head was held again, the reconciler queued it every sweep until the PR left the lookback window: the dispatcher dropped each copy, but each one counted in `FullReviewsQueued` and used up the sweep's limit of 10. Until an execution is recorded (while the pooled priority queue defers the review, or while a review already running at the head blocks it), it's still queued again each sweep.
