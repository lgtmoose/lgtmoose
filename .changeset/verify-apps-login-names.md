---
"lgtmoose": minor
---

With `verify.apps`, the verification planner is told each app's `VERIFY_LOGIN_*` names, read with DescribeSecret from that app's own environment, each environment once, and never a value. The prompt lists each app's names beside it and shows scenario format 2 when any app has names. Each app's scenarios are screened with its own names only: format 2 only for an app with names, and a scenario that fills from another app's variable is dropped. A failed read leaves only the apps with that environment without names. A block where no app has names, and a single-app block, get the same prompt and scenarios as before.
