---
"lgtmoose": minor
---

Verify runs count their runner task's compute against a per-repository monthly budget, `budgets.verifyPerRepoMonthlyUsd` (20 USD by default), at Fargate list prices: each run reserves its longest time before it starts and settles at the time ECS reports, and a run that would pass the budget is blocked with a comment saying so. Model spend and its caps are unchanged.
