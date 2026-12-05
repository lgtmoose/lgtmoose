---
"lgtmoose": minor
---

A repository can opt in to a verification plan in the summary (`verify_plan.enabled: true` in `.lgtmoose.yaml` on the base branch). A "How to verify (suggested plan)" section lists three to eight scenarios, each with a goal, steps and the expected result, marked as covered by a named existing test or as manual. The planner runs once per head commit on the fast tier, in the sandbox, from the diff, the conventions, the linked tickets' text (where the summary may show it) and the tests it finds. Every later run at that head shows the same plan, and a run that only answers replies reuses it and never makes one. It's advice only: it's labelled a plan, never a result, and it never changes the decision. Its output is validated and capped, and the section stays under 6,000 characters. The evals add verification plan scenarios that check every step refers to behaviour the pull request changed.
