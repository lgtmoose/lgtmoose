---
"lgtmoose": patch
---

The egress proxy sends a TCP keepalive probe on a model connection that has been quiet for 60 seconds. On AWS with the `standard` and `cloud` profiles, the NAT gateway no longer drops a model stream that stays quiet for 350 seconds or more. The proxy still closes a tunnel with no traffic for 10 minutes.
