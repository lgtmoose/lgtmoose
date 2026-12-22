---
"lgtmoose": minor
---

Reviews read a `REVIEW.md` at the root of the repository by default, before the other convention files. At most 100 files that match `conventions` are read, copies included; later matches are listed under "Convention files left out". A repository that sets `conventions` reads only the globs it lists.
