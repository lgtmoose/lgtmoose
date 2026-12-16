---
"lgtmoose": minor
---

With verify runs on, the dashboard's API can now set, list and remove verify environments on AWS: its role may create, replace, tag, describe, restore and schedule the deletion of `lgtmoose/verify/*` secrets, and is explicitly denied reading them. With verify runs off, nothing changes.
