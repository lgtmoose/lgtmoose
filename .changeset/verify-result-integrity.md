---
"lgtmoose": patch
---

Verify runs give the pull request's app no AWS credentials: the run task has no task role, and the per-repository runner roles are gone. The control task reads the run's environment at prepare and puts its values in the run's input, which finish deletes; an environment it can't read blocks the run as `env_unreadable` before anything starts. Each run also gets a random nonce that the runner's executor copies into its result, and a result without the run's nonce is recorded as blocked (`result_unverified`) and raises or closes no finding. The upgrade adds a `nonce` column to `verify_runs`.
