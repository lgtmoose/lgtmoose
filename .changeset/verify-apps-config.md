---
"lgtmoose": minor
---

A repository's `verify:` block can describe several apps in the new `verify.apps` (NIC-1873): each with a name, the paths that belong to it, its own start commands, ready check, environment and hosts, and optionally its own image, setup, timeout and blocking, which the top level otherwise sets for every app. `.lgtmoose.yaml` validates it, but running the apps lands in a later release: until then `@lgtmoose verify` replies that `verify.apps` isn't supported yet, and nothing runs. A block without `apps` works as before. See docs/verify.md.
