---
"lgtmoose": patch
---

When a pull request changes `.lgtmoose.yaml`, the reviewer and the recheck are told what the settings it uses mean, so a finding that a narrower setting fixes, such as one repository in `registries` in place of all of `github.com`, can close. Convention files such as `CLAUDE.md` can no longer ask for a lower severity on an authorization, tenant-scoping, money or secrets finding.
