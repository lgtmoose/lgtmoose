---
"lgtmoose": patch
---

On a deployment with several tenants, `budgets.monthlyUsd` now counts what all of them spent this month, as documented. Before, each tenant could spend up to it. There, only the deploy config sets that cap: a `budgets.monthlyUsd` an organization's owner sets as a runtime setting caps that organization's own spend, and its Usage page shows its spend against its own cap only. The deployment's `spend cap alert` log lines and the `BudgetUsed` metric count the same total, so the alarms on it fire in time. Runs the reconciler settles now raise the spend alerts too, and a failure to read the month's totals after a run settles is no longer logged as "spend not settled".
