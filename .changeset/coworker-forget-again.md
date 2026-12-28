---
"lgtmoose": patch
---

A confirmed `/coworker forget` that fails while Slack is down is run again, for up to an hour on AWS and about 13 minutes with Docker Compose. It deletes nothing when the person was added back after you asked, and tells you so.
