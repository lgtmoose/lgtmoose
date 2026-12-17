---
"lgtmoose": patch
---

The coworker now runs a write once its asker approves it: an approval wakes a worker, which checks the write rule again, sends the call with the source's write token (`writeSources` in the chat secret), and tells the asker by DM whether it ran.
