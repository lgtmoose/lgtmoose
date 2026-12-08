---
"lgtmoose": patch
---

The dashboard's Runs page names who reviewed a run's batches on its PR author's own credential. After the deployment's providers, owners of the repository's org and the author, matched by user ID, see each personal provider by its id, as "claude-personal (author's)"; everyone else who can read the repository sees "author's credential" in place of the ids. A batch recorded on a person's token before personal providers were named shows as "author's credential" to everyone (beside named ones, owners and the author see "author's credential (provider not recorded)"). The runs API adds `personalProviders` (empty for those who may not see them) and `authorCredential` beside `providers`, which still lists only the deployment's providers. It never sends the ids to a CLI token, and `lgtmoose runs` doesn't show providers.

If you deployed from `main` and named a personal provider `person`, rename it: that id is now refused for a personal provider (see docs/upgrading.md).

With `--secrets-dir` (docker compose), `lgtmoose auth ... --mine`, `auth list --mine` and `auth remove --mine` read `deploy/compose/lgtmoose.config.json`, without its `$schema` as the runner does, or `LGTMOOSE_CONFIG` when it's set and not empty or only whitespace, as the runner reads it; before, they read only `lgtmoose.config.ts`. The commands they print, such as how to remove a credential, name `--secrets-dir` too. Every other command reads the config as before.
