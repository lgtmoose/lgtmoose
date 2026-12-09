---
"lgtmoose": patch
---

`lgtmoose settings set` and `unset` now need a token with the `admin:org` or `write:org` scope (`gh auth refresh --scopes write:org`), not just an org owner's read token; fine-grained tokens can read settings but not change them. `unset` always works, even when a later release made the stored overrides invalid, and `list` then answers 409 naming them, so you can see what to unset.
