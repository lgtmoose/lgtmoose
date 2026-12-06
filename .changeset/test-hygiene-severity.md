---
"lgtmoose": patch
---

Rate findings about how a test is written (structure, names, assertion style, waits, non-null assertions, setup and teardown, requests for more cases) as nits, unless the test could pass while the code under test is wrong and the finding says how. The rule packs now say that a thrown error fails a test, that a synchronous `act()` callback needs no `await`, and that a suggested fix must never weaken what a test checks.
