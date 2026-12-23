---
"lgtmoose": minor
---

A repository can have a review's nits listed in one collapsed block in the review body instead of as inline comments, with `gate.nits: collapsed` in `.lgtmoose.yaml`. `gate.nit_cap` still applies, and the default, `inline`, changes nothing. Deploy this version before a repository sets the key: an older LGTMoose rejects a config with a key it doesn't know.
