---
"lgtmoose": patch
---

Signing in to a custom source now sends the source's resource exactly as the source publishes it. Before, one with no path got a slash added, and a strict source refused every sign-in. A source that answers `unauthorized_client` now gets a new registration at the next connect.
