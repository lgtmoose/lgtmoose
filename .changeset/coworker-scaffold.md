---
"lgtmoose": minor
---

A new `coworker.enabled` setting, off by default, deploys an early scaffold of the coworker in its own stack, Lgtmoose-Coworker: a turn queue with a dead-letter queue and alarm, a secret for the chat app's credentials, and a worker that takes no turns yet. With it off nothing changes, and with it on the reviewer's stacks don't change either.
