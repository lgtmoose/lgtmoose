---
"lgtmoose": patch
---

Under docker compose too, a stored setting that became invalid no longer stops the reconciler's whole run. It skips what needs that section, does the rest, logs the section's name, and still reports the failure ([what is skipped](docs/architecture.md#an-invalid-setting-in-the-reconciler)).
