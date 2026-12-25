---
"lgtmoose": patch
---

When two automatic reviews of the same commit run side by side and the first approves, one that requests changes now posts its review, findings and check run. Before, the approval covered it: its blocking finding was never shown, and the check stayed passed.
