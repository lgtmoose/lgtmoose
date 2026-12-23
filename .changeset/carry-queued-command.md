---
"lgtmoose": patch
---

A push no longer drops a review someone asked for that waits in the pooled priority queue: the push's own review does what was asked, on the new commit. In the queue, a `review` command no longer replaces a `full review` of the same commit, replies no longer replace a decision that's to be made again, a label someone adds joins the review queued for the commit instead of replacing it, and a replaced entry counts toward the daily limits of the person who asked last.
