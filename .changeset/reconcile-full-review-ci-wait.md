---
"lgtmoose": patch
---

A full review that waits for CI on a commit that was already reviewed no longer depends on a webhook to start. The reconciler checks that wait again too, so the review starts on a fork's pull request, after a missed webhook, or once `review.wait_timeout_minutes` has passed with a check still running. Before, someone had to comment `@lgtmoose full review` again.
