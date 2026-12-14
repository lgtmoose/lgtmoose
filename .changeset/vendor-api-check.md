---
"lgtmoose": patch
---

The reviewer now checks calls to a third-party API against the docs, specs, SDK types or fixtures for that API in the repository. When the repository has none, it lists what the call assumes (endpoint, method, fields, formats and units, auth, error handling) as a nit that asks the author to confirm them, instead of saying nothing.
