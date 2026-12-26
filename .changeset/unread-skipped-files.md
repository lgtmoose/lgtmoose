---
"lgtmoose": patch
---

A review that only decides again no longer approves a commit with a file nobody read because its review skipped it, once it is no longer skipped: `.lgtmoose.yaml`, `.gitattributes`, the default skips or the scripts of a `package.json` on the base changed. The summary names the file, and `@lgtmoose review` reads just that.
