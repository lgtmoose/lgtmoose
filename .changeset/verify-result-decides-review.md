---
"lgtmoose": patch
---

`@lgtmoose review` on a commit that's already reviewed now makes the decision again when a verify run of that commit changed what blocks the merge and no decision counts it yet. Before, it could take the place of the queued decision and then be turned away, so the check kept its earlier result.
