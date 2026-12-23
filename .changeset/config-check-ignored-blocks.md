---
"lgtmoose": minor
---

A pull request that changes `.lgtmoose.yaml` now gets a should-fix finding when its copy has an invalid `verify` or `decline` block. The finding names the bad keys and says what stops working. As before, reviews don't fail on these blocks: the whole block is ignored until it's fixed.
