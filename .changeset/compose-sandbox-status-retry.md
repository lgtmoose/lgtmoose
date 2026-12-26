---
"lgtmoose": patch
---

On docker compose, one short database error while a batch waits for a credential slot, or just before its sandbox starts, no longer fails the batch or moves it to the next provider: the check is tried again after 10 and then 20 seconds.
