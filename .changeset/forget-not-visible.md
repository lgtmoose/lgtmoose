---
"lgtmoose": patch
---

The coworker's `/coworker forget` treats a user id Slack answers `user_not_visible` for, as it may for a Slack Connect user whose organization disconnected, like one Slack doesn't know, so the forget runs instead of failing on every try.
