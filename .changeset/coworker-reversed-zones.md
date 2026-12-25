---
"lgtmoose": patch
---

`/coworker routine add` now refuses time zones such as `Etc/GMT+2`, whose sign means the opposite of what it seems: `Etc/GMT+2` is two hours behind UTC.
