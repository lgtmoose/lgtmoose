---
"lgtmoose": patch
---

Each coworker routine now has its own monthly spend cap, `coworker.routineMonthlyCapUsd`, a quarter of `coworker.monthlyCapUsd` when unset. A routine that reaches it stops until the next month and tells its creator.
