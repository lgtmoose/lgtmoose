---
"lgtmoose": patch
---

`lgtmoose deploy` refuses a deploy that would replace the coworker's restored database in place, which would rebuild it from `restoreFromSnapshot` and lose every row written since the restore (NIC-1772).
