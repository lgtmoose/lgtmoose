---
"lgtmoose": patch
---

A verify run can start by itself after a clean review. It's off unless the deployment sets `verify.allowAfterReview: true` and the repository's `verify:` block has `trigger: after_review`. Code that nobody has read then runs with the app's test credentials, and only the latest push is checked to be a person's, so read [A run after a clean review](https://github.com/lgtmoose/lgtmoose/blob/main/docs/verify.md#a-run-after-a-clean-review) before you turn it on. `@lgtmoose verify` works as before.
