---
"lgtmoose": patch
---

Under docker compose, a database connection that drops while it's in use no longer ends the runner, the dashboard or the gateway. Before, a Postgres restart during a scheduled job or a transaction could end the runner, and its running reviews with it. The query that was running still fails, and a scheduled job that was running counts as failed and is run again. A daily learnings sync there now starts work for 4 minutes instead of 10, so it's normally done before a retry can start; what's left is picked up the next day. On AWS, the Lambdas and the control task no longer end that way either.
