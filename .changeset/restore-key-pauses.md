---
"lgtmoose": patch
---

The `coworker.restoreFromSnapshot` description and the restore runbook say when a later deploy, such as the first one after `lgtmoose destroy`, or a rollback to a deploy that had the key set, leaves the coworker paused until an admin runs `/coworker resume`.
