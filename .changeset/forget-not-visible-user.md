---
"lgtmoose": patch
---

For a user Slack won't show the coworker (`user_not_visible`), as with a Slack Connect user whose organization disconnected, `/coworker export` now says so instead of asking you to try again. `/coworker forget`'s summary now says Slack won't show the user, not that it doesn't know the id, and its log line's `lookup` is `not-visible`.
