---
"lgtmoose": patch
---

The `coworker.restoreFromSnapshot` description and the restore runbook say that a later deploy that builds the coworker's database from the snapshot again, such as turning the coworker back on with the key still set, leaves it paused until an admin runs `/coworker resume`.
