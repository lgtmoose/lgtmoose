---
"lgtmoose": minor
---

A repository can make open should-fix findings fail the `LGTMoose` check with `gate.fail_on: should_fix` in `.lgtmoose.yaml` on its base branch. Such a finding is then decided as a blocking one is: the review requests changes, the changes label is set and the check fails. Its severity, and who may decline it, stay the same. Missing ticket requirements and failed `warning` checks still only hold approval. The default, `blocking`, changes nothing. Upgrade before you set it: an older version refuses a `.lgtmoose.yaml` with a key it doesn't know, and then reviews no pull request into that branch.
