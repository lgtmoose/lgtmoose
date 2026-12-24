---
"lgtmoose": minor
---

The lockfile check notes a Yarn 4 git dependency in short form (`git@host:owner/repo.git`) from a host LGTMoose doesn't know, and a file in `uv.lock` whose checksum changes while its version doesn't. A note holds approval until a person has looked, so a Yarn 4 repository with such git dependencies should list their host, or their GitHub owner (`github.com/acme`), under `registries` in `.lgtmoose.yaml`.
