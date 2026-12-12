---
"lgtmoose": patch
---

Add tenant-scoped monthly `active_contributors` billing counter with RLS (`@lgtmoose/db`), shared bot/comment-only/human eligibility rules (`@lgtmoose/core`, `@lgtmoose/pipeline`), idempotent control recording on executed PR reviews (`apps/control`), and `/api/contributors/active` + `/api/usage/budget` dashboard exposure.
