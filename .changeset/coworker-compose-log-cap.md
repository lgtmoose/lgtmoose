---
"lgtmoose": patch
---

Under Docker Compose, the coworker's logs are capped at about 50 MB a service.

#### Manual steps

Under Docker Compose, `docker compose up -d --build` recreates the containers with the cap, which also deletes their old logs. If your Docker host uses a log driver other than `json-file`, `compose.yaml` now overrides it for the coworker: set `logging` in a `compose.override.yaml` to keep yours.
