---
"lgtmoose": patch
---

When something other than an open finding blocks or holds approval, such as a failed named check, a ticket gap or a verify result, the check run's title says so instead of "Changes requested: no open findings". The summary of a run that decides again on a commit whose review was incomplete no longer says it "only rechecked fix claims". `lgtmoose findings` and the dashboard no longer count should-fix verify findings when they say whether the decision counted more findings than are listed.
