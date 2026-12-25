---
"lgtmoose": minor
---

`review.wait_for_checks: required` now works in a stack of pull requests. It waits for the required checks of the branch the stack is based on, usually `main`, which GitHub applies to every pull request in the stack. Before, it read the parent pull request's branch, which usually requires none, so the review didn't wait.
