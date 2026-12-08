---
"lgtmoose": major
---

The dashboard's Runs page lists batches reviewed on a PR author's own credential. Since personal providers were added, such a run showed "—" for its providers. Now its providers are the deployment's, then the author's personal providers that ran batches: owners of the repository's org and the author, matched by user ID, see each by its id, as "claude-personal (author's)", and everyone else who can read the repository sees "author's credential" in place of the ids. A batch recorded before personal providers were named shows as "author's credential" to everyone. The runs API keeps `providers` for the deployment's providers and adds `personalProviders` (empty for those who may not see them) and `authorCredential`. It never sends the ids to a CLI token, and `lgtmoose runs` doesn't show providers. A run that fell back from the author's credential still lists only the provider that ran it. Provider usage, the spend ledger and caps, cooldowns and the Contributors page are unchanged.

Upgrading: a personal provider (`credentials: "personal"`) may no longer have the id `person`, which rows recorded before personal providers use. `deploy` refuses such a config, and under docker compose the runner refuses to start. Rename it, and store its people's credentials again under the new id (see docs/upgrading.md). A shared provider may still be called `person`.
