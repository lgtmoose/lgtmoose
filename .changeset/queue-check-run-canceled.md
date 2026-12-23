---
"lgtmoose": patch
---

A queued review that is canceled no longer leaves its `LGTMoose` check run `skipped`, which GitHub counts as passing for a required check, on a commit nobody reviewed. The check run stays open while another review of the commit is queued or running. After that it shows the commit's earlier LGTMoose result, or `action_required` when there is none (`neutral` with `gate.check_run: optional` or `off`). Queue updates and cancels also no longer overwrite the decision another review of the same commit wrote to that check run.
