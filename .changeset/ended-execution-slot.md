---
"lgtmoose": patch
---

A pooled review whose execution fails before its run is recorded no longer counts as running for up to six hours: its slot in the tenant's pool is free once the failure is recorded, and a later run on the commit can close the queue's `LGTMoose` check run.
