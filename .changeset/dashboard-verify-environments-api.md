---
"lgtmoose": minor
---

The dashboard API has routes for an org owner to set, list (names only) and remove a listed repository's verify environments, recorded in a new `verify_environment_events` table. On AWS they refuse every request until the dashboard's access to verify environments is deployed in a later release.
