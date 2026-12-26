---
"lgtmoose": minor
---

Record what each model attempt sent, and name a run's batches in its summary (NIC-2612). For Claude Code and the Agent SDK, `provider_usage` now keeps each attempt's number of model calls and the input size of its first and largest request, and the `tenant_data` export has them as `modelCalls`, `firstRequestTokens` and `largestContextTokens`. They are `null` for Codex and Grok Build, which don't report them, and for earlier attempts. The summary's **Run details** counts the run's batches by role, with the attempts that were abandoned. No migration, and nothing about prompts, models, costs or decisions changes. The docs' estimate of the walkthrough's cost is also corrected, from about $0.02 to $0.03 down to about $0.01.
