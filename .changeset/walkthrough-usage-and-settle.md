---
"lgtmoose": patch
---

`lgtmoose review` writes the summary's walkthrough on Claude Code's `haiku`, as the review workflow does by default, instead of on `--model`. With `--json`, its usage is in `walkthroughUsage`, no longer added to the first batch's, so it's also there when no batch ran. If your account can't use `haiku`, the summary has no walkthrough.

A walkthrough or verification plan left out for lack of room on the author's credentials no longer counts as spend when the run never posts. Before, the reconciler settled it at its estimate.
