---
"lgtmoose": patch
---

A Grok Build run refuses to start unless `agent --version` reports the pinned Grok Build CLI version, so an `agent` from the unified grok CLI, which ignores the run's `cli-config.json` and its deny rules, can't run a review.
