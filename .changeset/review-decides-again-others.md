---
"lgtmoose": minor
---

`@lgtmoose review` now decides again on a commit that was already reviewed when its last decision counted another reviewer's comment. Resolve the comment's thread, then ask: LGTMoose reads the comments and threads again, normally without a model call. Before, only a push or `@lgtmoose full review` did. This adds a nullable `decision_others` column to `review_runs`; a commit whose last decision was made before the upgrade still needs a push or a full review, and so does one reviewed in shadow mode before the deployment went live.

A run that only decides again (`review`, `override` or a fix claim) no longer approves when the pull request's base changed since the commit's review and its diff now has something that review didn't see, such as a stacked pull request whose parent merged. The summary asks for a full review.
