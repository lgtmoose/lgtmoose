---
"lgtmoose": patch
---

An `@lgtmoose review` that waits in the pooled priority queue only to recheck fix claims or decide again on a reviewed commit is no longer lost when a verify run's decision, the run for a pull request marked ready, or the reconciler's full review for an approval starts for that commit. Before, that run took its place, and a push after it carried nothing on. A verify run's decision or a ready mark that has to wait in the queue too still takes its place, unless a bot opened the pull request or marked it ready.
