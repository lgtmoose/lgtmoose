---
"lgtmoose": patch
---

A reply on a commit that's already reviewed no longer turns its check back to waiting for CI, and near a spend cap it's judged when the budget left fits a reply judge. A decision made without reviewing code is no longer posted when the pull request's base changed its diff meanwhile, and it no longer makes a commit whose review a spend cap cut short count as reviewed.
