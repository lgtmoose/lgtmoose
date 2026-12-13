---
"lgtmoose": patch
---

A verify run's decision that changes the event of LGTMoose's latest review on the pull request now posts a review with it, even when it raised no new finding: closing the last blocking finding posts the approval (or the comment, when approval is held), so the latest review is no longer a stale request for changes. With the same event, it still posts none. A COMMENT review held for a reason other than its findings now says why in its own body ("Approval is held: …", with the `full review` command for a large PR), since the summary comment it pointed to is edited by the next run.
