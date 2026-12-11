---
"lgtmoose": minor
---

With `verify.blocking: true`, a verify run that completes for a pull request's reviewed head now makes its decision again at once: the LGTMoose check run, summary and status label follow its open blocking verify findings, without waiting for a push or posting a new review. The verify workflow's finish step may now send to the job queue.
