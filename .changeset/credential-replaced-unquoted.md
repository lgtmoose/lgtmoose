---
"lgtmoose": patch
---

After a person closes a credential finding, a different token or AWS key ID on the same unquoted line (`KEY=value`, `key: value`), or on a similar line added above it, now gets its own finding. Before, only a quoted one did. Findings already recorded keep matching: a declined one doesn't come back. A new password for the same user and host in a URL still isn't told apart, since passwords stay out of fingerprints.
