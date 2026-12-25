---
"lgtmoose": patch
---

An `@lgtmoose review` that waits in the pooled priority queue only to recheck fix claims or decide again on a reviewed commit is no longer lost when a base change, a reopen, `resume` or a push back to the commit starts a run in its place and a push then stops that run: the push's run does the review. Before, the push carried nothing on. When the run that takes its place has to wait in the queue too, a push still carries nothing.
