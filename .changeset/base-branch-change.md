---
"lgtmoose": minor
---

When a pull request's base branch changes and that changes its diff, LGTMoose now reviews the changed files again, with its check back in progress, and dismisses its earlier approval unless the new review approves. A base change that leaves the diff the same costs no model call.
