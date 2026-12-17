---
"lgtmoose": minor
---

Adds `lgtmoose verify env var set` and `unset` (NIC-1910): store or delete one verify environment variable at a time, as a setting (a public value) or, with `--secret`, a secret variable whose value is read only from a hidden prompt or stdin. `lgtmoose verify env list` now shows settings with their values and secret variables by name. `set`, `remove` and environments stored the old way behave as before.
