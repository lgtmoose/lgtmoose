---
"lgtmoose": patch
---

The dashboard API recognises GitHub's newer, longer App installation tokens (`ghs_<app id>_<JWT>`), so `lgtmoose findings` and the other commands that use it tell you to use a person's token instead of answering `bad-token`. It accepts tokens of up to 2,048 characters, up from 255.
