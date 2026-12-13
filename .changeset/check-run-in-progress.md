---
"lgtmoose": minor
---

The `LGTMoose` check run shows in progress while a review runs, from the moment the run's trigger and the wait for CI let it review the head. It's the run's own check run (a queued one the priority queue left open becomes it), and every way the run ends completes it: its decision, a wait for CI or the access gate as before, and now also a run turned away after it started, superseded, posting no decision of its own, or failed. A run that ends without a decision shows the head's earlier result again, or, with none, `skipped` only when the PR's head moved on or it closed, and otherwise a result that doesn't pass a required check. A run stopped while its batches run still leaves its check run in progress on that commit. See docs/architecture.md.
