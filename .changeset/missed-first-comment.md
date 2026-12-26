---
"lgtmoose": patch
---

The reconciler now picks up a comment missed while the gateway or the database was down on a pull request where LGTMoose had handled no comment yet. Before, it did so only once an earlier comment there was handled. It looks back to when the pull request was first recorded, and at most `reconcileLookbackHours`, so upgrading doesn't answer old comments.
