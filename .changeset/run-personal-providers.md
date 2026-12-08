---
"lgtmoose": patch
---

The dashboard's Runs page names who reviewed a run's batches on its PR author's own credential. After the deployment's providers, owners of the repository's org and the author, matched by user ID, see each personal provider by its id, as "claude-personal (author's)"; everyone else who can read the repository sees "author's credential" in place of the ids. A batch recorded on a person's token before personal providers were named shows as "author's credential" to everyone. The runs API adds `personalProviders` (empty for those who may not see them) and `authorCredential` beside `providers`, which still lists only the deployment's providers. It never sends the ids to a CLI token, and `lgtmoose runs` doesn't show providers.

If you deployed from `main` and named a personal provider `person`, rename it: that id is now refused for a personal provider (see docs/upgrading.md).

`lgtmoose auth` (such as `auth claude --mine` and `auth remove --mine`) and `lgtmoose migrate` read `deploy/compose/lgtmoose.config.json` (without its `$schema`, as the runner does) when the checkout has no `lgtmoose.config.ts`, and a JSON config named by `LGTMOOSE_CONFIG` loads too. Before, under docker compose they needed a `lgtmoose.config.ts` and couldn't read the compose config.
