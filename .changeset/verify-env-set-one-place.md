---
"lgtmoose": patch
---

`lgtmoose verify env set` and the dashboard's whole-environment save refuse a name that is already a setting or secret variable of the environment, and more than 100 variables across the environment's own secret, settings and secret variables, before storing anything, with the messages a single variable's write gives. Before, they could store a name in two places, or pass the limit, and runs then refused the environment. `set` lists the environment's settings and secret variables first, so on AWS it needs `ssm:GetParametersByPath` on `/lgtmoose/verify/` and `secretsmanager:ListSecrets`; if it can't list them, it stores nothing.
