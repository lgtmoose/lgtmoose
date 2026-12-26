---
"lgtmoose": patch
---

On a deployment with several tenants, a repository renamed on GitHub, on its own or with its organization, keeps its history: pull requests with their findings and runs, pauses, named check results and overrides, verify runs, the queue, spend and learnings move to the new name with it. An earlier blocking finding still blocks. If the new name already has pull requests, theirs and the old ones stay apart, and the log line `repository renamed` says `carriedOver: false`.
