---
"lgtmoose": minor
---

`@lgtmoose review` now decides again on a commit that was already reviewed when its last decision counted another reviewer's comment. Resolve the comment's thread, then ask: LGTMoose reads the comments and threads again, without reviewing the code again. Before, only a push or `@lgtmoose full review` did. This adds a nullable `decision_others` column to `review_runs`; a commit whose last decision was made before the upgrade still needs a push or a full review.
