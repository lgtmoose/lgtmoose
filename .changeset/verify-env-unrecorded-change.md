---
"lgtmoose": patch
---

When a verify environment change in the dashboard's Settings is made but can't be recorded, the page now says it was made but not recorded and loads the list again, instead of showing it as a failure. The API's 500 for it carries `changed: true`.
