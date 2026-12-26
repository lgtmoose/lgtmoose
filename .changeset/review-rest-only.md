---
"lgtmoose": patch
---

`@lgtmoose review` and GitHub's Re-run on a commit whose review was incomplete now read only the files that review missed, instead of the whole pull request again. The two reviews count as one, also as the full review a large pull request's approval waits for, when the first was a first or full review. When the config, the rules, the base or the pull request changed since, or it can't be told, everything is read again and the summary says why. `@lgtmoose full review` always reads everything. Adds a nullable column to `review_runs`; the migration runs with the deploy.
