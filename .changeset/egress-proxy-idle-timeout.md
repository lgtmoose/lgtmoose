---
"lgtmoose": patch
---

The egress proxy no longer closes a tunnel with no traffic before 10 minutes, instead of 2, as Grok Build's network docs ask (NIC-1632). On AWS standard and cloud deployments, whose traffic leaves through a NAT gateway, a flow with no traffic for more than 350 seconds can still be dropped there. Every tunnel is still closed after 30 minutes, above the 20-minute limit on one batch.
