---
"lgtmoose": minor
---

A repository can list named checks in `.lgtmoose.yaml` on its base branch: pass/fail questions about the whole pull request, each `off`, `warning` or `error`. An error that fails or is inconclusive blocks the merge. A warning that fails or is inconclusive is a should-fix. Inconclusive never counts as a pass. Someone with write access can clear one with `@lgtmoose override`, under the same rule as declining a blocking finding. An override counts while the check's question and mode stay the same, is kept in the database, and on a commit that's already reviewed the decision is made again with it. A check that passed can't be overridden.
