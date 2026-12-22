---
"lgtmoose": patch
---

A review the priority queue started that ends without deciding no longer leaves its `LGTMoose` check run in progress on the pull request's head. That covers a bot's pull request that is skipped, a spend cap with nothing to post, a run that finds the same wait for CI, and a run that fails or doesn't start. The check run shows the commit's earlier LGTMoose result again, or `action_required` when there is none, once no other review of the commit is running or queued.
