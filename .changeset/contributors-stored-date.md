---
"lgtmoose": patch
---

The dashboard's Contributors page takes each credential's stored date from its tag, and calls `ListSecretVersionIds` only for a credential whose tag doesn't give it and for your own. In a large organization the page then makes far fewer of those calls, whose AWS account limit reviews share.
