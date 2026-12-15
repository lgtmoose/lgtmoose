---
"lgtmoose": patch
---

`lgtmoose destroy` run again after a failed destroy names only the databases that still exist before it asks, and leaves out the artifact bucket once the Data stack is gone. When a stack was updated or deleted since its create and can't be updated at the start, an earlier `--purge` may have set it to delete its data, so destroy now says that before the prompt. In that case it also lists the Data stack's snapshot, secret and bucket under "May be kept" instead of "Kept".
