---
"lgtmoose": patch
---

When something other than an open finding blocks, such as a failed named check or a verify result, the review's first line says what instead of only "Changes requested · no open findings". The check run's title also says so when findings are open but none of them blocks: "Changes requested: check api-contract failed, which blocks the merge (see Checks) · 1 nit" instead of "Changes requested: 1 nit".
