---
"lgtmoose": patch
---

On a deployment with several tenants, a tenant is matched by GitHub's account ID. A sign-in or a GitHub token gets a role in a tenant only when the account ID GitHub gives with that role is the one stored for the tenant, so signing in and `lgtmoose settings --org` also work under an organization's new name. **A tenant with no stored account ID is refused** until its installation gives one: [Upgrading](https://github.com/lgtmoose/lgtmoose/blob/main/docs/upgrading.md#notes-for-specific-changes) has the query that finds any and how to repair it. Other deployments are unchanged.
