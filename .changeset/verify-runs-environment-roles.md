---
"lgtmoose": minor
---

Verify runs: each repository in `verify.repos` gets its own runner task role, which may read only `lgtmoose/verify/<owner>/<repo>/*`, and the verify workflow starts each run as its repository's role. The runner now reads the run's named environment through the Secrets Manager VPC endpoint and gives its values to the app, redacted from the result. A completed run is no longer recorded as blocked for a missing environment: it stays running until results are read. With verify runs off, nothing changes.
