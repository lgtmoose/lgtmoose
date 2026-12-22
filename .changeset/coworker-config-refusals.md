---
"lgtmoose": patch
---

The config refuses a coworker write on a custom source, which could never run. An AWS deploy warns of a coworker source on a port other than 443, which the coworker can't reach there.

#### Manual steps

If `coworker.writes.allow` lists a custom source's tool, remove that entry before you upgrade: the coworker doesn't start with it.
