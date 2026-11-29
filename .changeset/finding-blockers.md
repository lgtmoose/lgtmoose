---
"lgtmoose": minor
---

Say why each open finding can't close yet, and who can unblock it (NIC-1202). The run that last considered a finding records the reason (migration 0031): nothing related changed, the recheck limit was reached (such a finding is now checked first on the next run), the recheck says it's still there, the recheck says it's fixed but didn't name the changed file that holds the fix, no review read the file that shows the fix, a fix this run couldn't apply, a protected finding whose commit a rebase took, a fix claim that can't be checked yet and why, or a decline by the pull request's author that needs someone else's. The summary comment's findings table, `lgtmoose findings` (md, text and json) and the dashboard's findings page and Copy for agent all show it, in the same words.
