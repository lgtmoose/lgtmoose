---
"lgtmoose": patch
---

The images apply Debian's pending security updates when they're built, on top of a newer `node:24-slim` base. That fixes the HIGH vulnerabilities the image scans started reporting in libpam, libzstd and zlib (CVE-2025-6020, CVE-2026-124851, CVE-2026-85091), which the base image doesn't carry yet.
