---
"lgtmoose": patch
---

A finding that names a lockfile, such as a new dependency with no checksum in `package-lock.json`, can now close when the fix is in that lockfile. The check of earlier findings is shown the lockfile's change, on a push, a `full review`, or once the finding is marked fixed. Findings in the `authz`, `tenant_scoping`, `money` and `secrets` categories, and possible prompt injections, are unchanged.
