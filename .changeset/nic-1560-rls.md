---
"lgtmoose": patch
---

Enable and force Postgres row-level security (`tenant_isolation` using `lgtmoose_current_tenant_id()`) across all 27 tenant-owned tables, harden `lgtmoose_claim_fix` and `lgtmoose_decline_finding` `SECURITY DEFINER` functions to enforce tenant boundaries (`0050_rls-and-security-definer`), add `ensureAppRole` (`NOBYPASSRLS`) and enforce `NOBYPASSRLS` plus tenant-scoped dashboard views across DB role helpers (`NIC-1560`, `NIC-1570` Part 2).
