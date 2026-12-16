---
"lgtmoose": patch
---

docs/upgrading.md has a how-to for deleting a coworker stack left after `coworker.enabled` was turned off by hand: check for a failed `--purge`, save what a restore needs, turn off the database's protection, delete the stack, and find and keep its final snapshot and secret.
