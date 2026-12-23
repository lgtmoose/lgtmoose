---
"lgtmoose": patch
---

A push that stops an `@lgtmoose override` from being decided no longer counts as a review someone asked for: with `on_push: manual`, a label or command trigger, or automatic reviews paused by `auto_pause_after`, the push waits as usual. The next review counts the override.
