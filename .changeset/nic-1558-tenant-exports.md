---
"lgtmoose": patch
---

Add RLS-enforced `tenant_exports` table and migration (`0054`), `withTenant`-scoped `tenant_data` and Business/Enterprise `audit_log` JSON export builders, encrypted S3 export storage (`tenants/<tenantId>/exports/<exportId>.json`) with expiring presigned URL delivery, and owner/plan-gated `/api/exports` dashboard endpoints (`NIC-1558`).
