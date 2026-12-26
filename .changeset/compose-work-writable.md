---
"lgtmoose": patch
---

Reviews run on docker compose. `/work` belonged to root there, so the runner and the sandboxes, which run as another user, couldn't write to it, and every review failed. Take the new `deploy/compose/compose.yaml` and rebuild the runner's image.

The build no longer gets `deploy/compose/secrets`, `settings`, `.env` and `lgtmoose.config.json`. They ended up in the build cache, though not in the images, and the secrets folder made the build fail for a user who isn't root. If you share or export that cache, clear it with `docker builder prune`.
