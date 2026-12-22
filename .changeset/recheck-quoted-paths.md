---
"lgtmoose": patch
---

A recheck now matches changed files whose paths have non-ASCII characters, such as `src/café/keys.ts`. A finding on such a file is rechecked after its fix, and one in a protected category (authorization, tenant scoping, money or secrets) can close.
