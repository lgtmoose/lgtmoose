---
"lgtmoose": patch
---

Grok Build reviews start on AWS again. The CLI's own sandbox needs Linux 6.2 or later, which Fargate doesn't run, so every Grok Build attempt there failed at start, with no fallback, and the batch wasn't reviewed. LGTMoose now starts the CLI with its sandbox off; the run's permissions, its copy of the checkout, the sandbox container and the egress proxy still confine it.
