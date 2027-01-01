---
"lgtmoose": patch
---

A pull request reopened as a draft, with the `skip-lgtmoose` label, or while LGTMoose missed the webhook no longer stays recorded as closed: the reconciler's next run corrects it, and starts no review for it. One whose review was waiting for CI when it closed stays recorded as closed until an event that can start a review, such as a push or marking it ready.
