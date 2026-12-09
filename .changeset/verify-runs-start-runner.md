---
"lgtmoose": minor
---

Verify runs: on AWS an accepted `@lgtmoose verify` now starts the isolated runner on the head commit's checkout, delivered through presigned S3 URLs, stores its result with the run's artifacts, and stops the task after every run. The runner gets no environment values yet, so every run is recorded as blocked, never as a pass. With verify runs off, nothing changes.
