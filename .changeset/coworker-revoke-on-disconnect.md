---
"lgtmoose": patch
---

`/coworker disconnect <source>` now also asks the source to revoke the sign-in (OAuth token revocation), when the source publishes a revocation endpoint. The reply says whether the source confirmed it; if not, it tells the person to remove the coworker's access in their account's settings.
