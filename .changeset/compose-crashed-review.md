---
"lgtmoose": patch
---

On docker compose, when a review breaks off on an error in the runner, such as a database error between two batches, its run is now failed, its check on the pull request is completed, and the batches it never started cost nothing against the spend caps. The run used to stay running, with its check in progress and every batch at the estimate.
