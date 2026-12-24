---
"lgtmoose": minor
---

`registries` in `.lgtmoose.yaml` also takes a GitHub owner or repository, such as `github.com/acme` or `github.com/acme/tool`. A lockfile change that installs a package from there no longer holds approval. Deploy this version before a repository uses it: an older one refuses the value.
