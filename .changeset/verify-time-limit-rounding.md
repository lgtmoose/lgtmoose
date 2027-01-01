---
"lgtmoose": patch
---

A verify run that reaches its total time limit during a step is `blocked` with `time_limit`. Now and then it was reported as failed, because a timer can fire a millisecond before the clock reaches the limit.
