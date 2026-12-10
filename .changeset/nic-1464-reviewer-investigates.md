---
"lgtmoose": patch
---

The reviewer prompt now asks the model to read each changed file's code in context, and to search for the callers of any changed behaviour, signature or contract, before it answers. An answer with no findings is acceptable only after that checking.
