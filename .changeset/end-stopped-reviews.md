---
"lgtmoose": patch
---

A review whose execution someone stops by hand in Step Functions is now cleaned up. Once it has been stopped for 30 minutes, the reconciler ends its check as "Stopped" (`action_required`, or `neutral` with `gate.check_run: optional`), settles what its batches cost, and frees its review slot and pool units. Before, the cost and the slot took six hours, the pool units weren't given back, and the check stayed in progress. The next deploy gives the reconciler's role `states:DescribeExecution` on the review workflow's executions, read-only.
