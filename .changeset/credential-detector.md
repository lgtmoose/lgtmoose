---
"lgtmoose": minor
---

A line a pull request adds that holds a credential in a well-known format now gets a blocking `secrets` finding, found by plain code with no model. It covers private keys, GitHub, GitLab, Slack, Anthropic, OpenAI, Stripe and npm tokens, AWS access key IDs and passwords in URLs. The finding names the kind and never shows the value. It's on by default: list files that hold made-up credentials, such as test fixtures, under `secrets.allow` in `.lgtmoose.yaml` on the base branch.
