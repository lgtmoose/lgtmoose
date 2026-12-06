---
"lgtmoose": patch
---

The reconciler reads only the open PRs' records, and records closed PRs as out of review in one write per repository. Sweeps no longer read and update every closed PR one row at a time.
