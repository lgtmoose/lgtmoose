---
"lgtmoose": patch
---

A `review` or `full review` that waited in the pooled priority queue is no longer lost when a push arrives just as the queue starts it: the push's own review does what was asked, on the new commit.
