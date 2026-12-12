---
"lgtmoose": patch
---

Add owner-only `/api/byo-credentials` endpoints (list, add/rotate, live connection verification, pool fallback toggle, and delete), global BYO auth-error alert surfacing on `/api/me` and dashboard routes, owner-only Model Keys (BYO) management UI in Settings (with masked fingerprints and tenant `ExternalId` trust policy), and least-privilege multi-tenant KMS `Encrypt`, `lgtmoose/tenant/*` Secrets Manager, and `ExternalId`-scoped STS verification grants in `DashboardStack`.
