---
"lgtmoose": patch
---

`review.auto_pause_after` and `review.on_push: manual` also apply when a pull request is reopened, and `on_push: manual` when it is marked ready for review, so pushing to it while it's closed or a draft no longer gets another automatic review past them. Its first review still starts by itself, and `@lgtmoose review` still starts one.
