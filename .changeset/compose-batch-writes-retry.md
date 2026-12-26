---
"lgtmoose": patch
---

On docker compose, a database outage of up to about 30 seconds as a batch ends no longer throws its output away and runs it again on the next provider, with the first run's usage left out of the spend: storing its output and its record is tried again after 10 and then 20 seconds. A batch that waits for a credential slot now asks again every 20 to 25 seconds, where before its waits grew to 2 minutes while slots stood free.
