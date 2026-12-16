---
"lgtmoose": patch
---

The App's reply to a comment (a command's reply, or the answer on a thread with no finding linked) is posted once, even when the comment's job is retried or the reconciler queues the same comment. A reply whose post fails is still tried again when the job is retried.
