---
"lgtmoose": minor
---

`@lgtmoose review` on a commit that was already reviewed now rechecks the findings marked fixed since, instead of saying it's reviewed already: no review batches, only those claims, and the decision is made again. A finding whose recheck names the file that holds the fix closes without waiting for a push.
