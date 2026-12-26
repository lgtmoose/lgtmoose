---
"lgtmoose": patch
---

A database error no longer puts the values of its query in a log line or a stored error: they're cut, and the query's text stays.

If you run LGTMoose on docker compose, check your older runner logs. If the database failed just as a review's refreshed ChatGPT sign-in was being saved, the log line held that sign-in in plain text, access and refresh token included. To look, search the logs, wherever you keep them, for `params:` in the lines that say `sandbox attempt failed` or `batch failed`. This only counts them, so no token is shown. Run it in `deploy/compose` before you upgrade, since it reads only the current containers' logs, and search any logs you keep elsewhere too:

```bash
docker compose logs runner | grep -E 'sandbox attempt failed|batch failed' | grep -c 'params:'
```

If there are any, sign in again: run `codex login` and replace the provider's file in `deploy/compose/secrets/` with its new `auth.json`. For an author's own sign-in, that person runs `lgtmoose auth codex --mine --id <provider id> --secrets-dir deploy/compose/secrets/person`. Then delete those logs.

Signing in again may not end the old sign-in, and ChatGPT's "Log out all" doesn't cover Codex CLI sessions. If someone else could have read those logs, treat that ChatGPT account's sign-in as exposed and report it to OpenAI's support.
