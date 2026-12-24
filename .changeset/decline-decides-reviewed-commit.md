---
"lgtmoose": patch
---

Declining a finding in its thread on a commit that's already reviewed now decides again where pushes don't start reviews (`review.trigger: command`, a missing label, `on_push: manual` or `auto_pause_after` reached). Before, the check said the pull request was waiting for a trigger, though nothing was pushed. `@lgtmoose review` also decides again on a reviewed commit after a finding was declined or resolved, instead of only saying that it's already reviewed.
