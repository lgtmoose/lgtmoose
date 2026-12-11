---
"lgtmoose": patch
---

A verify run no longer keeps its runner compute reserved, or stays `running`, after a passing failure. A secret read that fails for a moment (throttling, the network) on a retried prepare now fails the step instead of blocking the run as `env_unreadable`, so the workflow's finish deletes the run's input and settles its reservation at 0. Only a secret that doesn't exist, or isn't an environment, blocks the run as `env_unreadable`. And when finish can't delete the run's input, it logs that and still settles and records the run; the bucket's lifecycle rule removes the input later.
