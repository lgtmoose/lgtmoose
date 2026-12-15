---
"lgtmoose": patch
---

`lgtmoose destroy --purge` now asks "Delete the stacks and their data?" instead of "Delete everything, including all review data?", since the GitHub App, its secrets and a restore's copies of the coworker's database stay, and a stack CloudFormation can't update keeps its data (the message before the prompt says so).
