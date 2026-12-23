---
"lgtmoose": patch
---

A review the priority queue started no longer leaves the queue's `LGTMoose` check run in progress on the pull request's head when it ends without a decision there: a bot's pull request that is skipped, a spend cap with nothing to post, a run that finds the same wait for CI, or a run that fails or doesn't start. The check run shows the commit's earlier LGTMoose result again, or `action_required` when there is none (`neutral` with `gate.check_run: optional`), once no other review of the commit is running or queued. With `gate.check_run: off`, where a completed review left it in progress too, it ends `neutral`, titled "Check run off". Updating the check run holds up the start of a queued review for 5 seconds at most.
