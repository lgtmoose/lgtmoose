---
"lgtmoose": patch
---

The App's reply to a comment (a command's reply, or the answer on a thread with no finding linked) is posted at most once, even when the comment's job is retried or the reconciler queues the same comment. If posting the reply fails, the failure is logged and the reply isn't tried again.
