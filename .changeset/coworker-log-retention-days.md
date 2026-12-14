---
"lgtmoose": patch
---

The coworker's logs, its database's included, now keep `logRetentionDays` when it is set, like the reviewer's stacks. Without it they keep what they did: the functions' logs a week on the lean profile and a month otherwise, the database's a week. With a `logRetentionDays` longer than that already set, lines that expired before the upgrade don't come back; with one under a week, a restore can go back only that far (see docs/coworker-restore.md).
