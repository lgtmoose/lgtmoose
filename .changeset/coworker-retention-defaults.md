---
---

The coworker keeps less about each person (NIC-1696). The tool audit log is kept 90 days by default (`coworker.auditRetentionDays`). A deployment built from an earlier main, where the default was 365, deletes audit rows older than 90 days at its next daily prune unless it sets the key. The daily prune also blanks the asker's Slack user id on spend rows older than 13 months, keeping their cost and channel. [What the coworker keeps](docs/coworker-privacy.md) lists everything it keeps and for how long.
