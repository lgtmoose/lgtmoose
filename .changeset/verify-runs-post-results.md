---
"lgtmoose": patch
---

A verify run now posts its own comment on the pull request when it ends, with how many scenarios passed, failed and were blocked, and why blocked ones couldn't run (logged instead in shadow mode). With `verify.blocking: true`, its open findings block the merge at the pull request's next review. `lgtmoose findings` and the dashboard list verify findings as LGTMoose's own.
