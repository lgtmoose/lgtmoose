---
"lgtmoose": minor
---

In verify runs, `corepack pnpm` can download pnpm in `verify.setup`, because the setup container sets `NODE_USE_ENV_PROXY=1`, and `setup` and `start` commands find the programs pip installs, because `/work/home/.local/bin` is at the end of their `PATH`. A `PATH` in the run's environment still replaces the whole `PATH` for `start`.
