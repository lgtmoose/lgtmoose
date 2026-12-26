---
"lgtmoose": patch
---

A review reuses the finished batches of a run that never posted only when that run went by the same rules: the same base branch, the same config, and no change since on the base to a file that can hold rules for reviewers. Before, files read under older rules could count as read, and a first review could approve on them. A run that can't be compared is read again. A retry, or a push that stopped a review, still reuses that work while the rules are the same.
