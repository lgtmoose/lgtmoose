---
"lgtmoose": patch
---

A used-up Grok Build plan is now read as a plan limit when the CLI stops with `ActionRequiredError: Weekly usage limit reached. It resets in 5 days.` and no result. The batch moves to the next provider or waits for its author instead of failing, and an author's own credential sits out until that reset, at most a week.
