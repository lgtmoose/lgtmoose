---
"lgtmoose": patch
---

When every attempt of the post step fails after the review is posted, the commit's `LGTMoose` check run now ends with the result the review was posted with. Before, it showed the commit's earlier result, which could pass a required check over a new request for changes. Where the result isn't known, the check run says `action_required` (`neutral` with `gate.check_run: optional`) until a push or `@lgtmoose full review` starts another review.
