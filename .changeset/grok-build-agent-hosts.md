---
"lgtmoose": patch
---

A grok-build provider's runs no longer fail with `HTTPS proxy CONNECT failed: 403 Forbidden`: the egress proxy now allows the agent hosts Grok Build's server assigns (`agent.*` and `agentn.*` under `api5.cursor.sh`), as its network configuration docs list them. Under docker compose, update `LGTMOOSE_EGRESS_HOSTS` after upgrading (see Upgrading).
