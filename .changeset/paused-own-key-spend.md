---
"lgtmoose": patch
---

On a deployment with several tenants, a run that stops because an organization's own model key is paused no longer adds its whole estimate to `budgets.monthlyUsd` and the organization's budgets: batches that never started cost nothing once the run settles. A batch that failed outright on an organization's own key now counts as paid for by that key, not by the deployment. A bootstrap from review history now settles at the same cost whether its own post step or the reconciler settles it.
