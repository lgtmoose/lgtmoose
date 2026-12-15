---
"lgtmoose": patch
---

`lgtmoose destroy --purge` now says before its prompt that a restore's copies of the coworker's database are kept, and asks "Delete the stacks and all their data?" instead of "Delete everything" then. The copies stay until you delete them; After the restore in docs/coworker-restore.md says which to keep and for how long.
