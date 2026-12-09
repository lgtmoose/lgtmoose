---
"lgtmoose": minor
---

On a repository with `verify_plan.enabled: true` and a `verify:` block at the pull request's base, the verification planner also writes scenarios for verify runs from its plan, each with a short reason. Each scenario is checked against the scenario format, and one that fails is dropped with a note and never run. At most 8 scenarios of 20 steps are kept, with the head's plan. See docs/verify.md.
