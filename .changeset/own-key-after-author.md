---
"lgtmoose": patch
---

On a deployment with several tenants, a batch that failed outright on an organization's own model key now counts as paid for by that key also when the PR author's own credential was tried first. Before, it counted toward the deployment's `budgets.monthlyUsd`. The batch's cost is the same.
