---
"lgtmoose": patch
---

When a brief storage error keeps the post step from reading what a run's batches cost, the run now stays at its reservation and the reconciler settles it later from the batches' outputs. Before, it was settled for good, with such a batch counted at a default number of tokens. The review is posted as before. The last step of a bootstrap from review history does the same.
