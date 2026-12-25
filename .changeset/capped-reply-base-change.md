---
"lgtmoose": patch
---

When a pull request's base branch changed, its webhook was missed and a spend cap turned away a run for a reply, an `explain` or `verify-plan` meanwhile, the reconciler now still starts the review of the changed diff.
