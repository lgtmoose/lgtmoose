---
"lgtmoose": patch
---

Add `withTenant`, `isTenantId`, `assertTenantId`, and `TENANT_SETTING` in `@lgtmoose/db` to run database operations inside transactions with `SET LOCAL app.tenant_id` (`NIC-1570`), wire tenant context across `@lgtmoose/db`, `@lgtmoose/learnings`, `@lgtmoose/control`, and `@lgtmoose/gateway` stores defaulting to `DEFAULT_TENANT_ID`, and scope `localExecutionArn` by tenant (`NIC-1618`).
