---
"lgtmoose": minor
---

Let a large pull request be approved without another full review when little changed since the last one. `review.full_before_approval` in `.lgtmoose.yaml`, or `fullBeforeApproval` for the whole deployment, is `always` (the default, as before), `after_large_changes` or `never`. With `after_large_changes`, the last full review still counts when later reviews read every file that changed since and a text search finds no other file of the pull request that uses what changed. Remove both keys before you go back to an earlier version, which refuses them.
