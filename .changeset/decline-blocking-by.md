---
"lgtmoose": minor
---

A repository can name who may decline a blocking finding on a pull request they wrote, with `decline.blocking_by` in `.lgtmoose.yaml` on its default branch. It's checked live each time, never stored: only for a pull request based on the default branch as GitHub says then, with the config read at that branch's tip. Protected categories and `prompt_injection` findings still need someone other than the author. It applies to resolved threads, `ignore` and declines the reply judge reads (with the App's token) and to `lgtmoose findings ack` (with your own token); the dashboard's Decline points the author to those. Migration 0028 replaces `lgtmoose_decline_finding` with a version that takes the API's answer and still refuses the author a protected or `prompt_injection` finding.
