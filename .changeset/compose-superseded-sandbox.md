---
"lgtmoose": patch
---

On docker compose, a review stopped by a newer push or a closed pull request now has its running sandboxes ended within seconds, as on AWS, where before they kept running and spending until they finished. The next review waits for their credential slots until then, four minutes at most, so a ChatGPT sign-in that the stopped review refreshed is stored first instead of lost. A reply or an `explain` whose answer was cut short is answered by the pull request's next run.
