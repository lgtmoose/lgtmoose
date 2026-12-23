---
"lgtmoose": patch
---

A review that ends because the pull request's head moved on no longer completes its `LGTMoose` check run as `skipped`, which GitHub counts as passing for a required check. A force-push back to that commit could show a passing check on code nobody reviewed, and it stayed on a pull request whose automatic reviews are paused. The check run now shows the commit's earlier LGTMoose result, or `action_required` when there is none (`neutral` with `gate.check_run: optional`).
