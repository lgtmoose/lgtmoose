---
"lgtmoose": patch
---

An `@lgtmoose review` that waits in the pooled priority queue only to recheck fix claims or decide again on a reviewed commit is no longer lost when a base change, a reopen, `resume`, a push back to the commit, a verify run's decision or the pull request being marked ready has to wait too and takes its place: a push that comes while that run waits, or that stops it once it started from the queue, does the review for whoever asked. Before, the push carried nothing on.
