---
"lgtmoose": patch
---

The reviewer now checks code with side effects in other systems for retries after a lost response or a failed save, awaits between a check and the write that relies on it, and follow-up work sent to the current setting instead of the original record's. With the React pack on, it also checks for async results that land after the user switched account or item.
