---
"lgtmoose": minor
---

With verify runs on, deploy adds a setup task per base image and a verify setup proxy, which nothing starts yet. A later release runs a repository's install commands in it before each run. The setup task has no task role, no verify environment value and none of the run's URLs; its only way out is the setup proxy, which allows npm, PyPI, crates.io, the Go module proxy, Maven Central, RubyGems, Packagist and NuGet, and the hosts in the new `verify.setupHosts`. A carrier container packs `/work` and uploads it through a presigned PUT. The Workflow stack gains the `VerifySetupTaskDefinitionArns` and `VerifySetupSecurityGroupId` outputs, and the Proxy stack `VerifySetupProxyUrl`.
