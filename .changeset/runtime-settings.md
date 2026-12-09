---
"lgtmoose": minor
---

Owners of an allowed org can change the spend caps and prices in `budgets` without a redeploy, with `lgtmoose settings list|get|set|unset` or the dashboard API. The deploy config stays the default; a change applies to the next task, is checked against the config's schema, and is recorded in the `setting_events` table and the dashboard's log.
