---
"lgtmoose": patch
---

Switch `@lgtmoose/dashboard` from `#/` hash routing to clean History API URLs (`/findings`, `/runs`, `/usage`, `/settings`, `/welcome`, `/signed-out`), rewrite allowlisted SPA paths to `index.html` in CloudFront (`SpaPathRewrite`) and the local dashboard server while preserving legacy `#/...` links via `replaceState`, and stack the multi-tenant sidebar organization switcher above the user row so they do not overlap.
