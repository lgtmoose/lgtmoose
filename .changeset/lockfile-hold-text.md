---
"lgtmoose": patch
---

When a lockfile note says a package resolves from a host that's "not a known registry", the summary now says how to clear it: add the source to `registries` in `.lgtmoose.yaml` on the base branch, then merge the base branch into the pull request. `@lgtmoose help` says that a learning doesn't close an open finding or clear a hold, and that a verify run posts its result in a comment.
