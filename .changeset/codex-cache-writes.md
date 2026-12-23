---
"lgtmoose": patch
---

Codex usage now reports cache writes. OpenAI bills them apart from ordinary input, at 1.25 times its price for GPT-5.6 and later, but they were counted as ordinary input, so the cost estimate was low. They're now priced at the tier's `cacheWrite`, and the summary's usage line counts them as cached input, as for Claude Code. If you set `budgets.prices` for OpenAI models, set `cacheWrite` too: left out, it stays at the default for Claude models.
