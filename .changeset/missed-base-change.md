---
"lgtmoose": patch
---

The reconciler now also starts the review for a pull request whose base branch changed when GitHub's webhook was missed, and `@lgtmoose review` reviews a commit again when its diff changed with its base, instead of saying it's already reviewed.
