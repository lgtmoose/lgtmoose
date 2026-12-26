---
"lgtmoose": patch
---

`@lgtmoose review` on a commit whose review was incomplete, because a batch failed or ran out of the author's own credentials, now reviews it again instead of answering that it's already reviewed. The incomplete review's summary and check name that command, and say when the author's limit resets if that's known. A run's count of files done no longer includes the ones it couldn't read.
