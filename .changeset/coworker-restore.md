---
---

The coworker's database can be restored from a snapshot (NIC-1665): set `coworker.restoreFromSnapshot` and deploy, and the stack builds a new database from it and deletes the current one, keeping a final snapshot, once its deletion protection is turned off. [Restoring the coworker's database](docs/coworker-restore.md) is the runbook.
