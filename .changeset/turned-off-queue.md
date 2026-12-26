---
"lgtmoose": patch
---

On a deployment with several tenants, a review waiting in the priority queue no longer starts once its repository is turned off in the organization's settings. The queue's next pass cancels it, which frees its place, and closes its check run as it does any canceled review's: a commit nobody reviewed never passes. After the repository is turned on again, a push, a review command or, on a pull request updated recently, the reconciler starts a review.
