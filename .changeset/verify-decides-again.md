---
"lgtmoose": minor
---

With `verify.blocking: true`, a verify run that completes for a pull request's reviewed head now makes its decision again at once: the LGTMoose check run, summary and status label follow its open blocking verify findings, without waiting for a push or posting a new review. Where verify runs are deployed, the control task role may now send to the job queue; only the verify workflow's finish steps are given its URL.
