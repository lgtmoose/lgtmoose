---
"lgtmoose": minor
---

Org owners can change the access policy (`access.whenMissing`, `access.whenLimited`, `access.bots`), `commandAliases` and `batchStaggerSeconds` from the dashboard's Settings page or `lgtmoose settings`, without a redeploy. Each is checked with the deploy config's schema and rules, so an access value that reviews on the shared providers is refused when every provider is personal. The next prepare step, comment or learnings sync uses the change; the review workflow now reads the batch stagger from the prepare step's output. `roles` stays in the deploy config: which provider each role starts on is built into the review workflow at deploy.
