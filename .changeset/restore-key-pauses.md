---
"lgtmoose": patch
---

The `coworker.restoreFromSnapshot` description and the restore runbook say when a later deploy leaves the coworker paused while the key is set, or after a rollback to a deploy that had it set, such as one after `lgtmoose destroy`, until an admin runs `/coworker resume`.
