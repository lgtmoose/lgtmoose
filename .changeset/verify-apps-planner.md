---
"lgtmoose": minor
---

With `verify.apps` (NIC-1873), the verification planner now writes scenarios for each app: its prompt lists each app's name and paths, and it writes scenarios only for the apps the pull request changes, each app's checked on its own with the usual caps (at most 8 per app) and kept with the head's plan. A verify run takes its own app's scenarios, and is blocked as `no_app_scenarios` when the head has none for that app. Runs for several apps still don't start until the `verify` command for them lands. A `verify:` block without `apps` gets the same prompt and scenarios as before.
