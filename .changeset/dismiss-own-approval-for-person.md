---
"lgtmoose": patch
---

When a run leaves a pull request's approval to a person (`gate.human_approval`), LGTMoose now dismisses its own earlier approvals of it, which GitHub otherwise keeps after a comment review. A dismissal GitHub refuses is logged and the run still succeeds.
