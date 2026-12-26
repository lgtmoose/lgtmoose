---
"lgtmoose": minor
---

Spend caps now reserve closer to what a review batch costs, so **a cap can stop a review earlier than before**. The estimate could be several times too low, which let runs pass a cap by a lot. The 30-day average now takes only review batches that finished and reported their usage. Batches that failed, bootstraps, and runs settled before the average was kept (some at $0 for all their batches) no longer pull it down. Runs settled before this upgrade can still include review batches that failed or reported no usage, and leave the average after 30 days. Until a deployment has 10 review batches that finished and reported their usage, a review batch is estimated at 100,000 input and 20,000 output tokens ($0.60 at Sonnet's default prices, it was $0.27).

Check your caps after upgrading. Fewer batches fit under the same cap, and a cap below one review batch's estimate stops reviews entirely. Someone with write access can still run a review past the per-PR caps with a review command. This change doesn't affect what a settled batch costs. A stopped run's batch that left no output still counts at what was reserved for it, which can now be more.
