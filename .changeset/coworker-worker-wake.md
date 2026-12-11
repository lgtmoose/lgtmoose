---
---

The coworker's turn worker can drain the turn queue on each wake-up (`createWorkerHandler`, `wakeWorker`). The deployed handler is unchanged until the worker loads its settings. A turn whose lease ran out is now due again at once, without the retry delay.
