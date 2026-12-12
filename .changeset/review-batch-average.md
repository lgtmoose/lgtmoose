---
"lgtmoose": patch
---

A review batch's spend estimate is now the average cost of review batches only, so cheap fast-tier batches (reply judgements, ticket checks, the verification plan, the walkthrough) no longer pull it down and runs reserve enough for each review batch. Those smaller batches are estimated at their tier's default. The caps still count each run's whole settled cost, and runs settled before this upgrade, runs the reconciler settles and bootstraps still count all their batches in the average. Adds a migration with two nullable columns on `spend_ledger`.
