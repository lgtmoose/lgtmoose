---
"lgtmoose": patch
---

Implement fair multi-tenant scheduling with per-tenant run & batch concurrency caps, cross-tenant round-robin draining with a Business/Enterprise priority lane and spillover, global overflow queueing (`global_capacity`), CloudWatch EMF metrics, and a Cloud-only 5-minute p95 time-to-first-comment SLO alarm.
