---
"lgtmoose": patch
---

On AWS, a run that never reached its post step no longer counts too high in the spend caps: the reconciler now leaves out batches that were dropped for the author's budget or kept to the author's own credentials, averages review batches alone, and alerts at the repository's own monthly cap, as the post step does. Before, its role was refused the file that says so, and nothing was logged. Runs reserved before the upgrade settle as before.
