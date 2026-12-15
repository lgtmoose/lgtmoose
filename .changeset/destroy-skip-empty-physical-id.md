---
"lgtmoose": patch
---

`lgtmoose destroy` skips a database whose create failed before it existed, which CloudFormation can list with an empty id. Before, destroy asked RDS to turn off deletion protection on an empty identifier and stopped there.
