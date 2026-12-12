---
"lgtmoose": patch
---

Wire end-to-end KMS-sealed BYO credential handoff delivery from the credential broker through `presignBatch` and `apps/sandbox` (stripping LGTMoose AWS credentials for API keys and ECS container credential variables for Bedrock STS), plus multi-tenant `ByoHandoffKey` isolation, Bedrock broker wrapping, `Lgtmoose.ByoCredentialPaused` fail-closed state-machine handling, and `$.lease` attribution threading in `ReviewWorkflow`.
