---
"lgtmoose": patch
---

The coworker's logs, its database's included, now keep `logRetentionDays` when it is set, like the reviewer's stacks. Without it they keep what they did: the functions' logs a week on the lean profile and a month otherwise, the database's a week. With `logRetentionDays` already set, this upgrade changes how long the coworker's logs keep: lines that expired before it don't come back, and a value under the old default shortens how far back a restore can go (see docs/coworker-restore.md).
