---
"lgtmoose": minor
---

Skip generated files: those marked `linguist-generated` in the base commit's `.gitattributes`, those a `package.json` script in the base commit writes (such as a codegen's `-o` output), and those with a tool-style generated header (openapi-typescript's among them), so no findings are raised on them. Relate files through bare imports of the repository's own workspace packages. Check a finding someone marked fixed after any change to the PR's own files since it was raised, on either side of the diff, and close it only when the check names a file that holds the fix and that a review read. A claim the check couldn't settle isn't checked again at the same head (migrations 0029 and 0030).
