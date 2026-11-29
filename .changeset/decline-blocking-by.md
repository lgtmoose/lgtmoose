---
"lgtmoose": minor
---

A repository can name who may decline a blocking finding on a pull request they wrote, with `decline.blocking_by` in `.lgtmoose.yaml` on its default branch. It counts only for a pull request based on the default branch, read from its base, never its head. Protected categories still need someone other than the author. It applies to resolved threads, `ignore`, declines the reply judge reads, and answers from `lgtmoose findings` and the dashboard. Migration 0028 keeps the list per repository (moving only forward, from runs that post), records whether each pull request is based on the default branch, and replaces `lgtmoose_decline_finding` to follow it.
