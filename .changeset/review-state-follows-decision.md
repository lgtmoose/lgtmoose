---
"lgtmoose": patch
---

A verify run's decision that changes the event of LGTMoose's latest review on the pull request now posts a review with it, even when it raised no new finding: closing the last blocking finding posts the approval, or a comment when should-fix findings remain or approval is held, so the latest review states the current decision. Whenever it posts a comment (should-fix findings left open, approval held, or `gate.approve: false`), GitHub still shows LGTMoose as requesting changes: only an approval replaces that state. With the same event, it still posts none. A COMMENT review held for a reason other than its findings now says why in its own body ("Approval is held: …", with the `full review` command for a large PR), since the summary comment it pointed to is edited by the next run.
