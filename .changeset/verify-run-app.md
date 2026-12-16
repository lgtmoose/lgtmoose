---
"lgtmoose": patch
---

The deploy adds migration 0065, which gives each verify run the `verify.apps` app it is for (NIC-1873), so that once several apps run, one app's run never closes or overwrites another app's findings or comment. Every run is still the single app until per-app runs land, so findings, comments and the review's decision are as before.
