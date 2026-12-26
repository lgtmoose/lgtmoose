---
"lgtmoose": patch
---

A shared pool key is charged once for a batch when giving it back fails and is retried. When a review task on a person's own credential hits a rate limit, a plan limit or an auth refusal and then fails, that credential now cools down as it does after a task that finished.
