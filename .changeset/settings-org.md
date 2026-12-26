---
"lgtmoose": minor
---

`lgtmoose settings` takes `--org <login>`, so it works on a deployment with several tenants, such as LGTMoose Cloud, where every call was refused for not naming an organization. You need the same role and token as before: a member of that organization can read its settings, and an owner can change them. Leave it out on any other deployment, where it's refused.
