---
"lgtmoose": patch
---

`lgtmoose findings ack` takes `--org <login>`, which a deployment with several tenants, such as LGTMoose Cloud, needs to know whose finding it is; until now it always refused the command. Write access to the finding's repository is still needed. Other deployments refuse `--org`. On a deployment with several tenants, a token request for a repository whose owner isn't a tenant is now refused, even for an org in `allowedOrgs`: it used to get the settings and findings stored for the deployment itself, such as from before it had tenants.
