---
"lgtmoose": patch
---

`lgtmoose destroy`'s restore note now says to redo the forgets and other changes made since the snapshot's time before `/coworker resume`, only from lines saved before the destroy, since the coworker's logs are deleted with its stack, and to keep the snapshot while `restoreFromSnapshot` names it. With the coworker off and `restoreFromSnapshot` set, it gives the same note for the deploy that turns the coworker on.
