---
"lgtmoose": patch
---

When a pull request's base branch changes its diff, the ticket checklists and the verification plan made for the old diff are no longer reused: the review of the new diff makes them again, and `verify-plan` and `lgtmoose plan` don't show the old plan. Checklists and plans kept by earlier versions are still used while the diff is the same.
