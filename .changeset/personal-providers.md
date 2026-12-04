---
"lgtmoose": major
---

Cursor is now Grok Build: the `cursor-agent` harness is renamed `grok-build`, and `lgtmoose auth cursor` is now `lgtmoose auth grok-build`. A config with `harness: "cursor-agent"` no longer loads; set `harness: "grok-build"`. The deploy setting `LGTMOOSE_ALLOW_UNVERIFIED_CURSOR` (and the `lgtmoose:allowUnverifiedCursor` context key) is now `LGTMOOSE_ALLOW_UNVERIFIED_GROK_BUILD` (`lgtmoose:allowUnverifiedGrokBuild`).
