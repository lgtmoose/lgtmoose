---
"lgtmoose": patch
---

The reconciler queues the full review the approval gate waits for at most once per head. Before, when that review ended before it planned (turned away for CI, a spend cap or access, or failed while cloning) and a later run at the same head was held again, the reconciler queued it again every sweep until the PR left the lookback window: the dispatcher dropped each copy, but each one counted in `FullReviewsQueued` and used up the sweep's limit of 10.
