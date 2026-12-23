---
"lgtmoose": minor
---

A pull request that changes `.lgtmoose.yaml` now has its own copy checked. An invalid one gets a should-fix finding with the bad keys and the rules they break. Nothing in it is applied: the base branch's config still decides. When the config on the base branch is invalid, the `LGTMoose` check now fails and names the bad keys. Before, there could be no check at all.
