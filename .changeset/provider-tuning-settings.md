---
"lgtmoose": minor
---

Org owners can change each provider's model, `--effort` and thinking cap per tier from the dashboard's Settings page or `lgtmoose settings` (`providers.<id>.models.standard`, say), and the next batch uses it without a redeploy. Adding or removing a provider, its harness, auth and credentials, and a Bedrock or Vertex provider's models stay in the deploy config. Verifier batches now use `providers[].thinkingTokens.deep`, as documented, rather than the standard tier's cap.
