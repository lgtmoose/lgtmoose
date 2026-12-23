---
"lgtmoose": minor
---

"Update branch" or a clean rebase no longer costs a large pull request another full review. Its last complete full review still counts for approval at a new commit while the PR's change is the same: the same files, modes and content at the head and at the merge base. The summary says so. Another base branch, a changed `.lgtmoose.yaml` or changed rules for reviewers at the base, a blocking or should-fix finding that stopped counting since without a person settling it (a fix that may have been reverted, say), or a review whose stored record has expired still needs a new full review. A problem caused only by new base code in files the PR doesn't change is missed; comment `@lgtmoose full review` to have the PR read again.
