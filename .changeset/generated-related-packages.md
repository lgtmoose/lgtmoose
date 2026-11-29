---
"lgtmoose": minor
---

Skip generated files marked `linguist-generated` in the base commit's `.gitattributes`, or with more common generated headers (openapi-typescript's among them), so no findings are raised on them. Relate files through bare imports of the repository's own workspace packages. Check a finding someone marked fixed after any change since it was raised, on either side of the diff, and close it only when the check names the changed file that holds the fix (migration 0028).
