---
"lgtmoose": minor
---

With personal providers, a pull request whose author hasn't stored a credential isn't reviewed by default (`access.whenMissing: "block"`): it gets a check run and one comment, edited in place, saying how to add one, and the reconciler reviews it once they have. Bots' and forks' pull requests are skipped (`access.bots: "skip"`), and org owners see the pull requests waiting on credentials on the dashboard's Contributors page. See docs/access.md. The deprecated `personalCredentials.claude` works as before.
