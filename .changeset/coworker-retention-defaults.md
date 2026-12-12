---
---

The coworker keeps less about each person (NIC-1696). The tool audit log now defaults to 90 days (`coworker.auditRetentionDays`, which was 365). A deployment that never set it deletes audit rows older than 90 days at its next daily prune; set it to keep more. The daily prune also blanks the asker's Slack user id on spend rows older than 13 months, keeping their cost and channel. [What the coworker keeps](docs/coworker-privacy.md) lists everything it keeps and for how long.
