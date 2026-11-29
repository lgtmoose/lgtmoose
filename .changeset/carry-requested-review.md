---
"lgtmoose": patch
---

A review someone asked for (`@lgtmoose review`, `full review` or the review label) that a push supersedes before it finishes now runs on the new commit, as asked, instead of being dropped under `on_push: manual` or `trigger: command`. The pull request keeps one pending request until a run does it, and the reconciler queues one no run took on. Adds migration 0028.
