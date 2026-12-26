---
"lgtmoose": patch
---

A run that failed or was stopped in its prepare step no longer counts against the spend caps as if its batches had run. Its reservation is dropped, or, when the step had finished before the stop was noticed, settled at nothing.
