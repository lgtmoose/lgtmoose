---
"lgtmoose": minor
---

Incremental reviews also re-read related code: the functions in the reviewed files that the changed lines call, or that call a changed function, at most 20 functions and 400 lines a run. Findings in them are posted on their own lines, and the summary's first line says how many were re-read. `review.related_code: false` in `.lgtmoose.yaml` turns it off.
