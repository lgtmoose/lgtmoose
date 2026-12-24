---
"lgtmoose": patch
---

A paused pull request whose base branch changed no longer keeps an earlier passing check for another diff: the check says that the base changed while reviews are paused, and doesn't pass. `resume` then has the changed diff reviewed.
