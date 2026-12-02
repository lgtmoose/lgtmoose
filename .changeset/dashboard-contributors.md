---
"lgtmoose": minor
---

Add a Contributors page to the dashboard. Org owners see whether each person's reviews run on their own Claude token or the shared provider, when the token was stored and expires, and how its last use went; everyone else sees their own row. On AWS, anyone signed in can add, replace or remove their own Claude token there, after the same vendor-terms warning as `lgtmoose auth claude --mine`; under docker compose the dashboard never touches tokens, and the page points to that command instead. Logins of GitHub Enterprise Managed Users (with an underscore) can now store their own token.

Removing your own token (`lgtmoose auth remove --mine`, or the dashboard) now says what it does: LGTMoose stops using the token at once, and its secret, with every version, is deleted after the recovery window, unless a new token is stored before then: the secret is then kept, and the removed token's version stays in it, though LGTMoose never uses it. Removing doesn't revoke the token with Anthropic. A removal also takes `AWSPREVIOUS` off the token's version, which needs `secretsmanager:UpdateSecretVersionStage` on `lgtmoose/person/*`, for the `AWSPREVIOUS` stage only, for whoever runs the CLI.

Storing the same Claude token again no longer restarts its expiry: a `lgtmoose:first-stored` tag keeps when it was first stored, with a 12-character fingerprint of the token (never the token). A new token starts the date again.
