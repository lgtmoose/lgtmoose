---
"lgtmoose": patch
---

The summary's spend-cap notice no longer escapes the `$` of its amount, as the model usage line already doesn't for one cost. A `$` stays escaped when its line has another `$`, including one in a provider or payer name on the usage line.
