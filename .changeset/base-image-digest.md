---
"lgtmoose": patch
---

The images use a newer `node:24-slim` base. It carries Debian's fixes for HIGH vulnerabilities in libpam, libzstd and zlib (CVE-2025-6020, CVE-2026-124851, CVE-2026-85091), which the image scans had started reporting.
