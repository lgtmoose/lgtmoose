---
"lgtmoose": patch
---

On a deployment with several tenants, reviews go on after an organization or a repository is renamed on GitHub. A webhook's repository is matched by GitHub's repository ID, within the tenant of its installation, and the first pull request event under the new name moves the repository to it. One that was turned off stays off, also when an installation event lists the new name first. A webhook for a repository the tenant doesn't list is now logged with the reason `repository_not_listed`; `repository_disabled` means that someone turned it off. Other deployments are unchanged.
