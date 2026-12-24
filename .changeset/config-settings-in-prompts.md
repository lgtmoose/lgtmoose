---
"lgtmoose": patch
---

When a pull request changes `.lgtmoose.yaml`, the reviewer and the recheck are told what the settings it uses mean, so a finding that a narrower setting fixes, such as one repository in `registries` in place of all of `github.com`, can close. The reviewer is now told that convention files such as `CLAUDE.md` can't lower a severity, above all for authorization, tenant-scoping, money and secrets findings.
