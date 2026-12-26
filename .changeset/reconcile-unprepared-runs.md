---
"lgtmoose": patch
---

A run that was stopped before any try of its prepare step finished no longer counts at its estimate for good: the reconciler drops its reservation once it's 6 hours old. A reservation made before this upgrade is settled as before.
