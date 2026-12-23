---
"lgtmoose": patch
---

The `tenant_data` export has each attempt's cached input: `cacheReadTokens` and `cacheWriteTokens` on every `providerUsage` entry, `null` where the harness reported none. `inputTokens` is unchanged and still leaves cached input out.
