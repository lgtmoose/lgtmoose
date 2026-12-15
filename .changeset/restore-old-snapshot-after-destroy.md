---
---

The restore runbook now says that after `lgtmoose destroy`, before the coworker is deployed again, the snapshot `restoreFromSnapshot` named before should be deleted without restoring first. This applies once no config you deploy from names it and any snapshot named instead is available. A final snapshot is the exception.
