---
"lgtmoose": minor
---

A repository can name who may decline a blocking finding on a pull request they wrote, with `decline.blocking_by` in `.lgtmoose.yaml` on its default branch. It's read at that branch's current tip, and counts only for a pull request based on it; a retargeted pull request is noted from `pull_request.edited` without a review. Protected categories and `prompt_injection` findings still need someone other than the author. It applies to resolved threads, `ignore`, declines the reply judge reads, and answers from `lgtmoose findings` and the dashboard. Migration 0028 keeps the list per repository (replaced only by a later observation, from runs that post), records whether each pull request is based on the default branch (unknown until its next run), and replaces `lgtmoose_decline_finding` to follow it.
