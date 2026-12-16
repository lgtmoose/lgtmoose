---
"lgtmoose": patch
---

Coworker: a custom source sign-in whose access token has expired, with no refresh token to renew it, now counts as not connected. The coworker tells the person to run `/coworker connect` again and offers none of the source's tools until they do.
