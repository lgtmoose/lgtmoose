---
"lgtmoose": patch
---

Under docker compose, a failure to retire unused learnings no longer ends the reconciler's run there. As on AWS, it's logged and counted in `ReconcileErrors`, and reading reactions, learning from declined findings and settling spend still run.
