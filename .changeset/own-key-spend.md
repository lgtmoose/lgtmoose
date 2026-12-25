---
"lgtmoose": patch
---

On a deployment with several tenants, `budgets.monthlyUsd`, its `spend cap alert` log lines and the `BudgetUsed` metric no longer count what ran on an organization's own model key or AWS role, once the run settles: the deployment didn't pay for it. Before, a busy organization on its own key could use up the cap and stop every other organization's reviews. The organization's own budgets and the caps per repository and per PR still count those runs, and runs settled before the upgrade count as they did.
