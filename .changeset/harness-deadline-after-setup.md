---
"lgtmoose": patch
---

A review's time limit now starts once the harness has set up the run (its temporary home, and for grok-build the copy of the checkout), so slow setup no longer counts against the model's time. Setup has its own limit of 5 minutes (`HARNESS_SETUP_TIMEOUT_MS`) and fails the batch as a timeout past it. The sandbox task's timeout, its presigned URLs and its credential leases on AWS, and the container timeout and lease on the compose runner, are each 5 minutes longer to cover it. This applies to the agent-sdk, claude-code, codex and grok-build harnesses.
