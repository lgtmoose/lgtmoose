---
"lgtmoose": patch
---

An `@lgtmoose review` that waits in the pooled priority queue only to recheck fix claims or decide again on a reviewed commit is no longer lost when a verify run's decision comes, the pull request is marked ready, or the reconciler starts a full review of the commit for an approval. Before, that job took its place, and a push after it carried nothing on.
