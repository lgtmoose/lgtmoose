---
"lgtmoose": patch
---

`@lgtmoose override <check>` is now refused after a force-push back to an older commit that was reviewed but isn't the last one reviewed. Before, it started an ordinary paid review there, which could skip the wait for CI. The reply says why, and to comment `@lgtmoose review` first. Nothing is recorded and no run starts.
