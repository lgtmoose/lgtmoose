---
"lgtmoose": patch
---

On docker compose, a runner told to stop now ends its running reviews at once, instead of leaving them and their sandboxes for a later start to clean up. A review that's already being posted may finish. The reconciler doesn't run a review that a restart ended again, unless it hadn't started yet: push again or comment `@lgtmoose review`. A ChatGPT sign-in that a sandbox refreshed is now kept when the runner stops, is killed or has to end the sandbox, where before the refresh was lost and the provider could need a new sign-in.
