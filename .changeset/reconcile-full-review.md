---
"lgtmoose": patch
---

Queue the full review a large pull request's approval waits for. The reconciler starts one for a PR whose head's newest run held approval only for it (`review.full_before_approval_lines`), once per head and not on a paused PR, so approval no longer needs a `full review` comment. It doesn't lift spend caps, skip the CI wait or start the `auto_pause_after` count over.
