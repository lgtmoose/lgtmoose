---
"lgtmoose": patch
---

On AWS, a job that keeps failing no longer costs its pull request the jobs waiting behind it. Up to nine of them could go to the dead-letter queue with it, untried: a push, a review command or a **Re-run**, say. The dispatcher now takes one job at a time.
