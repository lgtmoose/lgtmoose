---
"lgtmoose": patch
---

The dashboard's Runs page lists the personal providers a run reviewed on. Since personal providers were added, a run on a PR author's own credential showed "—" for its providers. Now it shows each as "<id> (author's)", beside the deployment's providers, and a token recorded before personal providers were named shows as "author's token". The runs API keeps `providers` for the deployment's providers and adds `personalProviders` and `authorToken`. A run that fell back from the author's credential still lists only the provider that ran it. Provider usage, spend, cooldowns and the Contributors page are unchanged: spend on an author's credential isn't the deployment's.
