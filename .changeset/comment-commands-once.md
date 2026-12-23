---
"lgtmoose": patch
---

A comment's `@lgtmoose` commands no longer run again when its job is retried after they all ran and were answered, or when the reconciler queues the same comment. Before, the second run could add a reply that made no sense, such as "This finding is already declined." after an `ignore` that worked, or pause a PR again after someone resumed it.
