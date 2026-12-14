---
"lgtmoose": patch
---

The `coworker.restoreFromSnapshot` description and the restore runbook say which later deploys leave the coworker paused while the key is set, such as a rebuild from the snapshot or a deploy after `lgtmoose destroy`, until an admin runs `/coworker resume`.
