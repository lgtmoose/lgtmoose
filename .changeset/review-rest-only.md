---
"lgtmoose": patch
---

`@lgtmoose review` and GitHub's Re-run on a commit whose first or full review was incomplete now read only the files that review missed, instead of the whole pull request again. The two reviews count as one, also as the full review a large pull request's approval waits for. After an incomplete review of a push they read everything, as before. So they do, and the summary says why, when the config, the rules, the base or the pull request changed since, when a blocking or should-fix finding of an earlier commit is still open, or when it can't be told. `@lgtmoose full review` always reads everything. Adds a nullable column to `review_runs`; the migration runs with the deploy.
