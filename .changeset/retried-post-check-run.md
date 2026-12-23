---
"lgtmoose": patch
---

When the post step fails after posting its review and the pull request's head moves on before the retry, the reviewed commit's `LGTMoose` check run now gets the result the review was posted with. Before, it ended as `skipped`, which GitHub counts as passing for a required check, even on a commit with a blocking finding. Where that result isn't known, the check run says `action_required` (`neutral` with `gate.check_run: optional`).
