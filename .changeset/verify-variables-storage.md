---
"lgtmoose": minor
---

Verify runs read an environment's settings and secret variables alongside its own secret (NIC-1910): settings are public values in SSM Parameter Store under `/lgtmoose/verify/<owner>/<repo>/<env>/`, and secret variables are one Secrets Manager secret each under the environment's name. A run merges them within the existing limits, blocks as `env_unreadable` when a variable is stored in two places, and the verification planner's sign-in names include `VERIFY_LOGIN_` secret variables. The control task's role may now read `/lgtmoose/verify/*` parameters and call `secretsmanager:ListSecrets`. Nothing writes settings or secret variables yet; environments stored the old way run as before. See docs/verify.md.
