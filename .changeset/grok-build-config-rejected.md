---
"lgtmoose": patch
---

A Grok Build attempt fails as a process error when the CLI rejected the run's `cli-config.json` (it renames it to `cli-config.json.bad` and runs on its defaults, without the deny rules), instead of reviewing without them.
