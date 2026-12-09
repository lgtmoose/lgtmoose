---
"lgtmoose": patch
---

The dashboard's Runs page now shows which batches ran on the PR author's own credential: org owners and the author see the personal provider's id, everyone else sees "author's credential". A personal provider can no longer be called `person`, and with `--secrets-dir`, `lgtmoose auth ... --mine` reads `deploy/compose/lgtmoose.config.json` instead of `lgtmoose.config.ts` (see docs/upgrading.md).
