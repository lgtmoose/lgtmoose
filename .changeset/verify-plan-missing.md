---
"lgtmoose": patch
---

On AWS with one tenant, `@lgtmoose verify-plan` on a commit with no stored plan now starts a run to make one. Before, S3 could refuse the read of a plan that wasn't there, and the reply said the plan couldn't be read.
