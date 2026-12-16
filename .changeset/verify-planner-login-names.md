---
"lgtmoose": minor
---

The verification planner can write scenarios that sign in to the app. Storing a verify environment, with `lgtmoose verify env set` or the dashboard's API, also tags it with the names of its `VERIFY_LOGIN_*` variables (`lgtmoose:login-keys`), never their values. When a repository's verify environment has such variables, the planner is told their names, read from the secret's tags with DescribeSecret, and writes scenario format 2, whose `fill` steps may type one of them (`fromEnv`); screening drops a scenario that names any other variable. Without them, the planner's prompt and scenarios are unchanged. The control task's role gains `secretsmanager:DescribeSecret` on `lgtmoose/verify/*`.
