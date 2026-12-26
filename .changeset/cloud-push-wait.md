---
"lgtmoose": patch
---

On a deployment with several tenants, an organization can no longer set `reviewDebounceSeconds`: it was saved and shown, but changed nothing, since the deployment has one push wait for every organization. Setting it is refused, and one already stored is ignored and can be unset. **One stored for the whole deployment, such as before it had tenants, no longer applies either**: set `reviewDebounceSeconds` in the deploy config instead. Other deployments are unchanged.
