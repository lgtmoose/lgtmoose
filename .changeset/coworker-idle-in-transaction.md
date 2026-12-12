---
---

The coworker's database pool now has Postgres end a connection left idle inside a transaction for 10 seconds, so a function that vanishes mid-transaction frees the spend and schedule locks within that time (NIC-1656).
