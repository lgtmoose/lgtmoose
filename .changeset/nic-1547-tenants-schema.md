---
"lgtmoose": patch
---

Add the `tenants` table, `DEFAULT_TENANT_ID` self-hosted default tenant row, and `tenant_id` columns with leading `tenant_id` primary keys and indexes across all 27 tenant-owned tables (migration `0049_tenants-and-tenant-id`), updating Drizzle `onConflict` targets to match.
