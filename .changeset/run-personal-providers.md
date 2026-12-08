---
"lgtmoose": minor
---

The dashboard's Runs page lists batches reviewed on a PR author's own credential. Since personal providers were added, such a run showed "—" for its providers. Now everyone who can read the repository sees "author's credential" beside the deployment's providers, and owners of the repository's org and the author see which personal provider it was, as "<id> (author's)". A token recorded before personal providers were named shows as "author's credential" to everyone. The runs API keeps `providers` for the deployment's providers and adds `personalProviders` (empty for those who may not see them) and `authorCredential`. It never sends the provider id to a CLI token, and `lgtmoose runs` doesn't show providers. A run that fell back from the author's credential still lists only the provider that ran it. Provider usage, the spend ledger and caps, cooldowns and the Contributors page are unchanged.

Upgrading: a provider may no longer have the id `person`, which rows recorded before personal providers use, and `deploy` refuses a config that has one. Rename it, and store its credentials again under the new id (see docs/upgrading.md).
