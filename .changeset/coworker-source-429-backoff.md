---
"lgtmoose": patch
---

The coworker now waits and tries again, at most twice, when a tool source answers HTTP 429, for reads and approved writes alike. It waits for the source's `Retry-After`, or a short backoff, and never more than 5 seconds.
