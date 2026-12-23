---
"lgtmoose": patch
---

With the coworker on, `lgtmoose deploy` also checks that its database's deletion protection is on, and turns it back on if an interrupted `lgtmoose destroy` left it off. Before, it did this only for the reviewer's database.
