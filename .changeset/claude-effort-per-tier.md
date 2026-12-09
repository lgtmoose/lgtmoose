---
"lgtmoose": patch
---

Claude Code and Agent SDK reviews now pass an explicit `--effort` for their tier (`low` fast, `high` standard, `xhigh` deep), so a first-party model no longer falls back to a lower default effort and approves without reading the code. Override it per provider and tier with `providers[].effort`.
