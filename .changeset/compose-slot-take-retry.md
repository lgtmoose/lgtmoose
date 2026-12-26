---
"lgtmoose": patch
---

On docker compose, one short database error while a batch takes a credential slot no longer fails the batch or skips the author's credential: the call is tried again after 10 and then 20 seconds.
