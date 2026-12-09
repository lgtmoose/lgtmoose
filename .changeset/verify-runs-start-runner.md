---
"lgtmoose": minor
---

Verify runs: on AWS an accepted `@lgtmoose verify` now starts the isolated runner on the head commit's checkout, delivered through presigned S3 URLs, stores its result with the run's artifacts, and stops the task after every run. A run the runner can't complete is recorded as blocked, with why. With verify runs off, nothing changes.
