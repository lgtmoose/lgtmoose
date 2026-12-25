---
"lgtmoose": patch
---

On AWS, the coworker's API takes 100 requests a second (a burst of 200), not 20 (a burst of 40), so many Slack profile changes at once don't block commands, clicks and questions.
