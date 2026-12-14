---
"lgtmoose": patch
---

`lgtmoose destroy` now deletes the coworker too. It turns off the coworker database's deletion protection before deleting any stack, and with `--purge` switches the coworker stack to delete its database and secret, as it does for the Data stack. Before, a destroy with the coworker deployed failed at its stack and left its database. Destroy refuses to start while a coworker stack is left from before `coworker.enabled` was turned off. Destroy now reads stack resources with `cloudformation:ListStackResources` instead of `DescribeStackResources`: a role scoped to the old list needs it. When a failed destroy switches stacks back to keeping their data, it no longer redeploys a stack the destroy already deleted.
