---
"lgtmoose": patch
---

The compose dashboard no longer fails to start with "The dashboard signing key is too short" when two starts create its signing key at once. The key is written under a temporary name and linked into place, so a start never reads a key file that's still being written.
