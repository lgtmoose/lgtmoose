---
"lgtmoose": patch
---

`lgtmoose destroy`'s refusal for a coworker stack left after `coworker.enabled` was turned off no longer promises a final snapshot if you delete that stack yourself. It now says that a failed earlier `--purge` can leave the stack set to delete its data, and the stack then keeps neither its database nor its secret.
