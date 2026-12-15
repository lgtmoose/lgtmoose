---
"lgtmoose": patch
---

`lgtmoose destroy --purge` now asks "Delete the stacks and their data?" instead of "Delete everything, including all review data?", since the GitHub App and its secrets stay and, as the message before the prompt says, a restore's copies of the coworker's database and the data of a stack CloudFormation can't update are kept.
