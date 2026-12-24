---
"lgtmoose": patch
---

`review.auto_pause_after` also applies when a pull request is marked ready for review, so pushing to it as a draft and marking it ready again no longer gets past the limit. The first time a pull request opened as a draft is marked ready, it is still reviewed. The docs now say that only finished reviews count.
