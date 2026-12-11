---
"lgtmoose": minor
---

The status label now follows the decision: a review that comments with should-fix findings, and doesn't block the merge, sets the pending label (`labels.pending`, "Ready for Review" by default) instead of the changes label, which is now only for a review that requests changes. The summary's usage line counts cache reads and writes in its input tokens, as the cost estimate does, and says how many were cached, for example `1.2M in (1.1M cached), 2.6k out`.
