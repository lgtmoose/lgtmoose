---
"lgtmoose": patch
---

Coworker: a new setting, `coworker.databaseMaxStorageGiB`, sets how far the coworker's database grows on its own (50 GiB by default). Raise it before restoring a snapshot of more than 45 GiB: RDS refuses a maximum less than 10% above the database's storage, which failed the deploy.
