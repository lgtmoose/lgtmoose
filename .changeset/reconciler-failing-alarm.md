---
"lgtmoose": minor
---

On AWS, a new alarm, `ReconcilerFailingAlarm`, goes off when the reconciler had no run without errors for 3 intervals in a row: its runs had errors, failed, timed out or didn't start. It notifies the address or topic in `alarms`, like the others, and adds about $0.10 a month. See [The reconciler keeps failing](https://github.com/lgtmoose/lgtmoose/blob/main/docs/troubleshooting.md#the-reconciler-keeps-failing).
