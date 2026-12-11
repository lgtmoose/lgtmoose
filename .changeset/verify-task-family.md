---
"lgtmoose": patch
---

A deploy while verify runs are in flight no longer blocks them: the verify workflow starts the run task by its family, so it runs the latest revision, and the workflow may run any revision of that family.
