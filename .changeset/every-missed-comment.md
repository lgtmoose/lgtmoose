---
"lgtmoose": patch
---

The reconciler now picks up every comment missed on a pull request while the gateway or the database was down, oldest first, at most 20 per pull request each run. Before, it picked up only the newest, so a command followed by another comment was lost. It leaves out comments that neither mention anyone nor reply in a review thread.
