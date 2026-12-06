---
"lgtmoose": patch
---

An auth refusal on a person's own credential is flagged once per release, not again on each retry of the release, so the broker log gets one `personal credential problem` line for it. docs/credentials.md now says what happens when the broker's AWS calls keep failing while it takes or gives back a person's lease.
