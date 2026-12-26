---
"lgtmoose": patch
---

After an answer to a reply, a question or `explain` on a commit that's already reviewed, the summary and the check run say that the run reviewed no code and decided again, instead of "reviewed the changes since" that same commit. A summary of a run that reviewed no code no longer says "0 files changed, +0 −0", or counts only some of the pull request's files: it leaves the counts and the file table out unless it has all of them.
