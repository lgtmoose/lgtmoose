---
"lgtmoose": patch
---

The dashboard's Runs page lists the personal providers a run reviewed on. Since personal providers were added, a run on a PR author's own credential showed "—" for its providers. Now owners of the repository's org and the author see each as "<id> (author's)", beside the deployment's providers, as the Contributors page shows people's credentials only to them. Anyone else, and a CLI token, sees "author's credential", as does a token recorded before personal providers were named. The runs API keeps `providers` for the deployment's providers and adds `personalProviders` (empty for those who may not see them) and `authorCredential`. A run that fell back from the author's credential still lists only the provider that ran it. Provider usage, the spend ledger and caps, cooldowns and the Contributors page are unchanged. A provider may no longer have the id `person`, which rows recorded before personal providers use.
