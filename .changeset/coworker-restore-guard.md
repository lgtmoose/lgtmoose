---
---

After a restore, a deploy that removes or changes `coworker.restoreFromSnapshot` now fails before it builds a new database, unless `coworker.replaceRestoredDatabase` names the snapshot being replaced.
