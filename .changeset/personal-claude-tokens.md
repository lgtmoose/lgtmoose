---
"lgtmoose": minor
---

Review a pull request on its author's own Claude token when they've stored one with `lgtmoose auth claude --mine` and `personalCredentials: { claude: true }` is set. Bots, forks and authors without a token stay on the configured providers, and a limit or refusal on the person's token falls back to them. The token reaches its review through a sealed, one-time handoff, never a task definition or the task's overrides. Each batch's credential, by person or provider, and why it fell back, is recorded in `provider_usage`.
