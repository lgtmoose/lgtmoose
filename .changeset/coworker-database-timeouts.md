---
---

The coworker's database connections give up after 3 seconds, and a statement after 5 (a minute for the daily prune), so a database that reboots or fails over fails a request with an error the coworker handles instead of the function timing out.
