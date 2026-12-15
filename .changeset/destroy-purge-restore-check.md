---
"lgtmoose": patch
---

`lgtmoose destroy --purge` now refuses, before it changes anything, when its redeploy of the coworker's stack would build a different database than the one the stack holds. That happens when `coworker.restoreFromSnapshot` was changed or unset since the stack was last deployed, and the redeploy would then restore or replace the database partway through destroy. Set the key back to what the stack was last deployed with, or run destroy without `--purge`.
