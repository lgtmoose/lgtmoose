---
"lgtmoose": patch
---

The coworker's restore builds the new database with the snapshot's storage size, so a snapshot past 20 GiB restores instead of failing the deploy, though one near the 50 GiB maximum can still fail (see the restore runbook).
