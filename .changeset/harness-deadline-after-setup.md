---
"lgtmoose": patch
---

A review's time limit now starts once the harness has set up the run (its temporary home, and for grok-build the copy of the checkout), so slow setup no longer counts against the model's time. This applies to the agent-sdk, claude-code, codex and grok-build harnesses.
