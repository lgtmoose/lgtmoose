---
"lgtmoose": patch
---

Coworker docs: the restore guard covers only a restored database. A restore replaces a database the stack built empty, at first or after a start-over, without asking, and the restore runbook and `replaceRestoredDatabase` now say so.
