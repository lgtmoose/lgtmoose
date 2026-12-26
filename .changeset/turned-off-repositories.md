---
"lgtmoose": patch
---

On a deployment with several tenants, a repository turned off in the organization's settings no longer gets a learnings sync pull request opened or updated, a status label put back, or a requested bootstrap started. What was started before still finishes: a sync pull request merged there is settled, and its closed pull requests are recorded. A deployment with one tenant is unchanged.
