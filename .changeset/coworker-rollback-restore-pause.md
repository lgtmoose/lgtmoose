---
"lgtmoose": patch
---

Coworker: a rollback onto a database the coworker had already restored from a snapshot no longer pauses it again. Each restore's pause is now recorded, with its snapshot, in the restored database. A migration adds the `coworker_restore_pauses` table.
