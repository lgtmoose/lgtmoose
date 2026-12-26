---
"lgtmoose": patch
---

An invalid stored `reviewDebounceSeconds` no longer stops every webhook job, nor an invalid `commandHint` every comment. Until it's valid again, pushes wait the default 60 seconds and nobody gets the handle hint, on AWS and under docker compose. The setting's name is logged, never its value. Any other invalid setting still fails what reads it ([details](docs/architecture.md#an-invalid-setting-in-the-reconciler)).
