---
"lgtmoose": patch
---

An `@lgtmoose override` no longer starts the `auto_pause_after` count over or lifts the pull request's spend caps, as a `review` does. It still decides again past a spend cap, also when the commit's last run was stopped by it.
