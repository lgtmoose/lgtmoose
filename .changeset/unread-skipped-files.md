---
"lgtmoose": patch
---

A review that only decides again no longer approves a commit with a file nobody read because its review skipped it, once `.lgtmoose.yaml`, `.gitattributes` or the default skips no longer do. The summary names the file, and `@lgtmoose review` reads just that.
