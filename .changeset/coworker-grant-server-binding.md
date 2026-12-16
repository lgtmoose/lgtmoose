---
"lgtmoose": patch
---

Each person's sign-in to a custom coworker source is now bound to the source's server URL as well as its name. Pointing a source's `url` at another server makes everyone connect it again, and their tokens for the old server are never sent to the new one. Sign-ins stored before this change no longer open, so people connect their custom sources once more.
