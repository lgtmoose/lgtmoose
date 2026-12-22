---
"lgtmoose": minor
---

`lgtmoose review --local` reviews the commits on your current branch before there's a pull request: what they change since the merge base with `--base` (origin's default branch when left out), by the base branch's `.lgtmoose.yaml` and conventions, with the same output and exit codes as `--dry-run`. It needs no GitHub token, writes nothing to GitHub or your checkout, records nothing, and says how many files have uncommitted changes it didn't review.
