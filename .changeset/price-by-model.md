---
"lgtmoose": patch
---

A tier with no `budgets.prices` is now priced by the model it runs, when the model's name says it's a Haiku, Sonnet or Opus one, instead of always at its tier's default model. **Some deployments' counted spend changes:** a reviewer on an Opus model now counts at the Opus price ($5 input, $25 output per million tokens) rather than Sonnet's, so spend caps are reached sooner, and one on Haiku counts at Haiku's. Default models on their default tiers cost the same as before, a price you set still applies, and runs already settled aren't changed. Before a run, its cost is estimated at the most expensive price among the shared providers' models. The warning about a tier's price now shows only for a model whose name says none of the three families, such as a Codex model or a Bedrock application inference profile ARN.
