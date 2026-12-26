---
"lgtmoose": patch
---

On a deployment with several tenants, the summary no longer gives the amount of the deployment's monthly cap when it stops a review, and neither do the dashboard's Settings page and `lgtmoose settings`: from it and its own spend, an organization could work out what the others spent. The deployment's logs, alerts and metrics still have it. With one tenant, nothing changes. The reconciler now reads the other tenants' monthly totals once per pass for its spend alerts, not once for each run it settles.
