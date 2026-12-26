---
"lgtmoose": patch
---

A ChatGPT sign-in that Codex refreshes during a review is handed back within about a second, instead of only when the review ends. On AWS, a review stopped partway, by a newer push for example, no longer loses it and leaves the stored sign-in unusable. On docker compose, that can still happen: there the runner takes the sign-in out of the sandbox only once its container has stopped.
