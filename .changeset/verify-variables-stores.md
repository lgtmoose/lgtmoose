---
"lgtmoose": patch
---

Adds the stores for verify environments' settings and secret variables (NIC-1910), one variable at a time in SSM Parameter Store or Secrets Manager, or files under docker compose. Nothing uses them yet: environments stored the old way, and their listing, behave exactly as before.
