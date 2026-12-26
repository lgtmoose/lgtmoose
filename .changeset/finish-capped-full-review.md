---
"lgtmoose": patch
---

On a large pull request, `@lgtmoose review` now finishes a first or full review that a spend cap stopped: it reads only the files that review didn't, and the two count as the full review the approval waits for. Before, it read those files but approval still waited for `@lgtmoose full review`, which read everything again. When the config, the rules, the base or the pull request changed since, it picks the commit up as before. When approval waits for a full review and none will start by itself, because the commit already had one, the summary and the review now say so instead of promising one.
