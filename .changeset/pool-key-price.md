---
"lgtmoose": patch
---

On a deployment with several tenants, a shared pool key's `spendCapUsd` now counts a batch whose CLI reports tokens but no dollar figure, as Codex does, at the same price as the other spend caps: its tier's, or its model's, or the one set in `budgets.prices`. Before, it counted at the standard tier's default price, so a `deep` batch counted too little and a `fast` one too much. A dollar figure the CLI reports still counts as it is, and what a key has already spent isn't changed.
