---
"lgtmoose": patch
---

Approve a large pull request only at a head a full review has read (`review.full_before_approval_lines`, 400 changed lines by default; 0 turns it off). A run that would otherwise approve it comments instead, with a check that holds the merge (`action_required`, neutral when the check is optional), and says to comment `@lgtmoose full review`.
