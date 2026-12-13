---
"lgtmoose": patch
---

The reviewer now checks code that moves money or creates records in another system for retries after a lost response or a failed save. It also checks for awaits between a check and a step that relies on it and moves money, creates a record in another system or grants access, older writes that overwrite newer ones where order matters, and follow-up work sent to the current setting instead of the original record's. With the React pack on, it also checks for async results that land after the user switched account or item. These new checks report as should-fix by default.
