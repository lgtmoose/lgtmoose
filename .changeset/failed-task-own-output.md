---
"lgtmoose": patch
---

On AWS, when a batch falls back to a second provider whose task writes its output and then fails, that output's cost now counts for the second provider, and the first provider's own cost is kept. Before, the second one's cost was put down to the first provider, and the first one's was lost. When it can't be told which attempt wrote the output, it counts as before.
