---
"lgtmoose": patch
---

A push after a pull request's base branch changed no longer leaves a file unread when the new base adds lines to its diff, such as a stacked pull request retargeted once its parent was squash-merged. LGTMoose reads such a file whole again instead of listing it as unchanged. Other pushes read no more than before. A pull request already reviewed after a retarget, before this upgrade, needs `@lgtmoose full review` to have those files read.
