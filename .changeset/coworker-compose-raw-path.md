---
"lgtmoose": patch
---

The coworker's docker compose chat service passes the request path raw, as API Gateway does, and answers 400 to a target with no single leading slash.
