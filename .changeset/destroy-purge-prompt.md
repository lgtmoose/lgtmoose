---
"lgtmoose": patch
---

`lgtmoose destroy --purge` now asks "Delete the stacks and their data?" instead of "Delete everything, including all review data?", since some things stay: the GitHub App and its secrets, a restore's copies of the coworker's database, and the data of a stack CloudFormation can't update.
