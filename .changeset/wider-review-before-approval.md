---
"lgtmoose": minor
---

With `review.full_before_approval: after_large_changes`, the review LGTMoose queues before it approves a large pull request can read only the files that changes since the last full review could affect. Once it has read them, the last full review counts and the pull request can be approved. When those are most of the pull request, too much changed, or it can't tell, it's still a full review. `@lgtmoose full review` still reads everything, but one asked for while a review of the commit is running is dropped, as before: ask again once that review is posted. Unlike a full review, this smaller one counts towards `review.auto_pause_after`.
