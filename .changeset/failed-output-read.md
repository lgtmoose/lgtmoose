---
"lgtmoose": patch
---

When the reconciler settles the spend of a run that never posted, and a storage error keeps it from reading a batch's output, it now leaves the run at its reservation and tries again on its next pass, until the run is 12 hours old. Before, one failed read settled the run at an estimate for good.
