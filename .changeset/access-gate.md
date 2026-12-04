---
"lgtmoose": minor
---

With personal providers, a pull request whose author hasn't stored a credential isn't reviewed by default (`access.whenMissing: "block"`): it gets a check run and one comment, edited in place, saying how to add one, and the reconciler reviews it once they have. Each batch tries only the personal providers its author stored, and with `whenLimited` of `next-personal` (the default) or `wait` it never falls back to the shared providers: once its wait for a free slot runs out, it ends unreviewed and the check run says it's waiting on the author's credentials. The verifier checks those runs on the author's credentials too, and skips verification, leaving the findings unverified, rather than use the shared providers. Bots' and forks' pull requests are skipped (`access.bots: "skip"`), and org owners see the pull requests waiting on credentials on the dashboard's Contributors page. See docs/access.md. The deprecated `personalCredentials.claude` works as before.
