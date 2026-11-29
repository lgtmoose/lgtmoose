---
"lgtmoose": patch
---

A review someone asked for (`@lgtmoose review`, `full review` or the review label) is now carried across pushes: when a push stops its run before it finishes, even while it waits for CI, the push's run reviews as asked on the new commit, instead of the request being dropped under `on_push: manual` or `trigger: command`. A run that finishes is the end of it, with no retries. Adds migration 0029.
