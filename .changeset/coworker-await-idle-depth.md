---
---

When the coworker's worker looks for turns and starts none, it now waits for its queue depth reading before it returns, so Lambda can't freeze the container with the reading unwritten.
