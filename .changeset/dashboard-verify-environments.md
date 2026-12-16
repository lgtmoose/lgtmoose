---
"lgtmoose": minor
---

The dashboard's Settings page has a Verify environments section: an org owner can list a repository's verify environments by their variables' names, create or replace one from typed variables or a pasted `.env` file, and remove one. Values are sent once and never shown. Where the dashboard can't manage them (verify runs off for the repository, not an owner, multi-tenant, docker compose), the section says why instead.
