---
"lgtmoose": patch
---

A review whose answer is prose followed by an unfenced JSON object is now read, instead of needing a repair turn or failing. The object must be the end of the answer and the only one that starts a line, so one quoted from the reviewed code isn't taken for the review. A bootstrapped or proposed learning's category is read like a finding's, so `Tenant-Scoping` is `tenant_scoping`.
