---
"lgtmoose": patch
---

On AWS, a run that fails in its prepare step, or whose prepare step ends after a newer push stopped it, no longer counts against the spend caps as if its batches had run. Its reservation is dropped, or, when the step had finished, settled at nothing. On docker compose this covers runs that fail in prepare, not ones stopped there.
