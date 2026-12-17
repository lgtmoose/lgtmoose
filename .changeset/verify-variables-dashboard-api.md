---
"lgtmoose": patch
---

The dashboard API lists a verify environment's settings with their values and its secret variables by name, and adds, replaces or removes one at a time (NIC-1910), recorded by name and kind in `verify_environment_events`. With verify runs on, the dashboard's role may list, write and delete the settings' SSM parameters under `/lgtmoose/verify/`. The whole-environment routes are unchanged.
