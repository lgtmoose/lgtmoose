---
"lgtmoose": patch
---

A finding whose category the model wrote in another style, such as `Tenant-Scoping` or `error handling`, is now read as the id it means (`tenant_scoping`, `error_handling`) before it's checked. Before, one such category failed the whole batch: its findings were lost and its files counted as not reviewed. A protected category written that way is protected too. The prompts and the JSON Schema the model sees are unchanged.
