---
"lgtmoose": minor
---

Verify runs read an environment's settings and secret variables alongside its own secret (NIC-1910). A run merges them within the existing limits of 100 variables and 32 KB, and blocks as `env_unreadable` when a variable is stored in two places. The verification planner's sign-in names include `VERIFY_LOGIN_` secret variables. The control task's role may now read `/lgtmoose/verify/*` parameters in SSM and call `secretsmanager:ListSecrets`. Nothing user-facing writes settings or secret variables yet. Environments stored only as their own secret run as before. See docs/verify.md.
