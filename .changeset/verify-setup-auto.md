---
"lgtmoose": minor
---

A repository's `verify:` block takes `setup: auto`, also on an app in `verify.apps`: one fixed install command, picked by the one lockfile at the root of the pull request's checkout (`pnpm-lock.yaml`, `package-lock.json`, `uv.lock`, `requirements.txt` or `go.sum`). With none of them, or more than one, the run is blocked and its comment gives a `setup` line to write instead. Leaving `setup` out still means no setup, and a list runs as before. Update LGTMoose before a repository sets it: an older version refuses the `verify:` block.
