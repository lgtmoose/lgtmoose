---
"lgtmoose": patch
---

Add Cloud commercial model-key pool in the credential broker (`Anthropic API -> Amazon Bedrock -> OpenAI API`) with per-key concurrency and spend limits, instant `429`/quota/`5xx`/auth failover without pausing reviews, CloudWatch EMF metrics (`CommercialPoolFailover`, `CommercialPoolKeyExhausted`, `CommercialPoolExhausted`, `CommercialPoolSpendWarning`) and multi-tenant CloudWatch alarms on `WorkflowStack`, plus structured commercial vendor zero-training and retention attestations in `@lgtmoose/config` and `docs/providers.md`.
