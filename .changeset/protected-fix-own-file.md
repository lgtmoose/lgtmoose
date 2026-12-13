---
"lgtmoose": patch
---

A blocking finding in a protected category (authz, tenant scoping, money, secrets) that was fixed in its own file now closes once the recheck says it's fixed. The recheck is now asked to name the file that holds the fix by its full path, which closing such a finding needs, instead of only its file name.
