---
---

`/coworker spend` reads its report in one query, so the first command on a cold chat endpoint opens one database connection instead of three and is less likely to time out.
