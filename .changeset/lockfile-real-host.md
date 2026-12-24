---
"lgtmoose": patch
---

The lockfile check notes a download address that may hide its real host, such as `https://evil.example?@registry.npmjs.org/x.tgz` or `//evil.example/x.tgz`, and reads hosts written with JSON escapes. Before, such a download got no note.
