---
"lgtmoose": patch
---

A database error no longer puts the values of its query in a log line or a stored error: they're cut, and the query's text stays.

If you run LGTMoose on docker compose, check your older runner logs. If the database failed just as a review's refreshed ChatGPT sign-in was being saved, the log line held that sign-in in plain text, access and refresh token included. To look, search the logs, wherever you keep them, for `params:` in the lines that say `sandbox attempt failed` or `batch failed`. This only counts them, so no token is shown:

```bash
docker compose logs runner | grep -E 'sandbox attempt failed|batch failed' | grep -c 'params:'
```

If there are any, sign in to ChatGPT again (`lgtmoose auth codex`; for an author's own sign-in, that person does it), then delete those logs.
