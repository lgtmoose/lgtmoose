---
"lgtmoose": patch
---

Findings are linked to their review comments again. LGTMoose read a new review's comments from the review's own comments endpoint, which gives no line or side, so no comment matched its finding: replies, `ignore`, `remember` and `explain` in a thread, and resolving a thread, did nothing. It now reads them from the pull request's review comments, kept to the new review's. Findings posted before this release stay unlinked.
