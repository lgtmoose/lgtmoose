---
"lgtmoose": patch
---

The reconciler no longer queues pull request jobs or starts bootstraps that would fail because of an invalid stored setting only a review run reads: `tickets`, `commandAliases`, `maxExplanations`, `maxReplyJudgements`, `batchStaggerSeconds` or `access`. It holds them until the setting is valid, does the rest, logs the section's name, and reports the failure, on AWS and under docker compose ([what is skipped](docs/architecture.md#an-invalid-setting-in-the-reconciler)).
