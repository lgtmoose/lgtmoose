---
"lgtmoose": minor
---

Add a Contributors page to the dashboard. Org owners see whether each person's reviews run on their own Claude token or the shared provider, when the token was stored and expires, and how its last use went; everyone else sees their own row. On AWS, anyone signed in can add, replace or remove their own Claude token there, after the same vendor-terms warning as `lgtmoose auth claude --mine`; under docker compose the dashboard never touches tokens, and the page points to that command instead. Logins of GitHub Enterprise Managed Users (with an underscore) can now store their own token.
