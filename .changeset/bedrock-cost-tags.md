---
"lgtmoose": minor
---

Tag Bedrock spend for Cost Explorer (NIC-1500). Each Bedrock tier pinned to a model ID or system inference profile, without a `[1m]`-style modifier, now gets an application inference profile, tagged `lgtmoose:deployment` and `lgtmoose:tier`, and the sandbox calls the profile instead of the model. Activate both tags once under Billing and Cost Management, Cost allocation tags. `lgtmoose:deployment` is the same in every deployment; tell deployments apart by account or Region. A runtime model override and a tier with a modifier stay untagged. See docs/costs.md.
