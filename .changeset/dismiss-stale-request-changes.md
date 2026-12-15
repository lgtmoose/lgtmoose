---
"lgtmoose": patch
---

When a run posts a COMMENT review with no open blocking finding, LGTMoose now dismisses its own earlier review that requested changes, so GitHub no longer shows it as requesting changes (with `gate.approve: false` it never cleared). A dismissal GitHub refuses is logged and the run still succeeds.
