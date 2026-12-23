---
"lgtmoose": patch
---

The deploy adds migration 0066, an index on `dispatched_executions` by tenant, repository and head commit (NIC-2097). The priority queue's check for a commit that already had a review no longer reads the whole table once per queued entry. While the index is built, starting or stopping a review waits, and then goes on. On a test machine that took about 0.2 seconds for 200,000 rows and 1.2 seconds for a million.
