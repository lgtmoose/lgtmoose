---
"lgtmoose": patch
---

The egress proxy now keeps a tunnel with no traffic open for 10 minutes instead of 2, as Grok Build's network docs ask, so a long, quiet grok-build agent stream is no longer cut mid-batch (NIC-1632). Every tunnel is still closed after 30 minutes, above the 20-minute limit on one batch.
