---
"lgtmoose": patch
---

With docker compose, the dashboard's list of pull requests waiting on their author's credentials loads again: its database login had no grant for `pull_request_dispatches`, so the list always failed. The login gets SELECT on four of that table's columns (`tenant_id`, `repo`, `number` and `closed_at`) the next time the runner starts. When the list can't be loaded, the Overview card and the Contributors page say so instead of "Nothing needs attention." or nothing at all, as do the verify environments' repositories in Settings, and the setup and org settings pages no longer show a failed read as "No repositories synced yet".
