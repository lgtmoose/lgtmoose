---
"lgtmoose": patch
---

The coworker no longer loses a finished answer when Slack limits its requests: it waits as long as Slack asks, up to 15 seconds in all, and sends it again. It also updates a streaming answer every three seconds, not every second.
