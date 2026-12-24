---
"lgtmoose": minor
---

The lockfile check notes a package in `bun.lock` or `uv.lock` that resolves from a host LGTMoose doesn't know, as it does for other lockfiles. It also reads Yarn 4's `__archiveUrl` addresses and pnpm's `git@host:owner/repo.git` repositories. A note holds approval until a person has looked, so a repository that uses a private registry or another index, such as `download.pytorch.org` or `npm.jsr.io`, should list its hosts under `registries` in `.lgtmoose.yaml`.
