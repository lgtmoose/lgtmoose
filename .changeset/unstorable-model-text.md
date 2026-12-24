---
"lgtmoose": patch
---

A review no longer gets stuck when a model's answer holds a character Postgres can't store. A NUL (which a model can write by accident when it quotes code with `\u0000` in it) or half of a surrogate pair is now shown and stored as `�`. Before, such a finding failed the post step after the review was out, so the check run, the summary comment and the label were never finished.
