---
"lgtmoose": minor
---

Tag Bedrock spend for Cost Explorer (NIC-1500). Each Bedrock tier pinned to a model ID or system inference profile now gets an application inference profile, tagged `lgtmoose:deployment` and `lgtmoose:tier`, and the sandbox calls the profile instead of the model. Activate both tags once under Billing and Cost Management, Cost allocation tags. A runtime model override and a tier on an alias stay untagged. See docs/costs.md.
