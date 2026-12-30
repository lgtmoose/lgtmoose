---
"lgtmoose": patch
---

When the coworker's worker can't apply a database migration, or a deploy on AWS fails on one, the error now starts with Postgres's own reason, such as "already exists" or "permission denied".
