---
"lgtmoose": minor
---

A repository can name who may decline a blocking finding on a pull request they wrote, with `decline.blocking_by` in `.lgtmoose.yaml`, read from the PR's base. Protected categories still need someone other than the author. It applies to resolved threads, `ignore`, declines the reply judge reads, and answers from `lgtmoose findings` and the dashboard. Migration 0028 stores the list on each pull request and replaces `lgtmoose_decline_finding` to follow it.
