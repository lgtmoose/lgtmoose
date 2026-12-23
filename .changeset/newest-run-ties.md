---
"lgtmoose": patch
---

When two runs of a pull request share an event time, the reconciler now goes by the one recorded last. Before, it could go by the older one: put back an outdated status label and review after a force-push back to a reviewed commit, not queue the full review an approval waits for, or miss or repeat the decision due once a draft is marked ready.
