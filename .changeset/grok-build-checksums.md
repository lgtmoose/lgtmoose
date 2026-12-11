---
"lgtmoose": patch
---

A `grok-build` provider no longer needs `LGTMOOSE_ALLOW_UNVERIFIED_GROK_BUILD=1`: the sandbox image now checks the pinned Grok Build CLI against the checksums the vendor publishes. docs/providers.md has Grok Build's current terms, service accounts and third-party model billing.
