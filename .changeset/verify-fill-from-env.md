---
"lgtmoose": minor
---

Verify-run scenarios have a format version 2, in which a `fill` step can type the value of a `VERIFY_LOGIN_*` variable from the run's environment (`fromEnv`) instead of a literal value. The value is redacted from the run's result like every other environment value, the field is masked in later screenshots, and a scenario is blocked as `env_missing` when the variable is missing or empty, or `env_value_short` when its value is under 8 characters. Version 1 scenarios still run, and the planner still writes version 1, so it can't write such steps yet.
