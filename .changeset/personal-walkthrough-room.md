---
"lgtmoose": patch
---

A review that waits on its author's own credentials now runs the walkthrough on those credentials when the review leaves room, and so does the verification plan when it's on. Before, both were always left out ("no room on the author's credentials"). The room kept back for the verifier counted each of its batches as if it could wait, ignoring the budget the verifier is planned within. Each takes one try's worth of the author's budget, and only when the verifier's plan for the most findings still fits after it. When there's truly no room, they're still left out quietly. The trade-off: on these runs the verifier no longer always comes first. With fewer findings, or when it runs on fewer of the author's providers (`stayWhenLimited`), the verifier can lose one waiting batch for each one taken. That batch tries once, and while the author is limited its finding goes unverified.
