---
"lgtmoose": patch
---

The coworker's restore builds the new database with the snapshot's storage size, so a snapshot past 20 GiB, and under the 50 GiB maximum, restores instead of failing the deploy.
