---
"lgtmoose": patch
---

A push after a pull request's base branch changed no longer leaves a file unread when the new base adds lines to its diff, such as a stacked pull request retargeted once its parent was squash-merged. LGTMoose reads such a file whole again instead of listing it as unchanged. Merging or updating from the base branch normally reads no more than before. A file is also read once more when its diff shrinks because the base gained the pull request's own earlier commits. A pull request already reviewed after a retarget, before this upgrade, needs `@lgtmoose full review` to have those files read.
