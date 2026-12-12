---
"lgtmoose": patch
---

Disallow consumer subscription auth (`oauth-token`, `chatgpt-login`, `access-token`, and `grok-build` `api-key`) and personal credentials (`credentials: "personal"`, `personalCredentials`, `access`, and `@lgtmoose/person-credentials`) when `profile: "cloud"` or Cloud mode (`MULTI_TENANT`, `CLOUD_INSTALLATIONS`, `LGTMOOSE_PROFILE=cloud`) is active across config validation, runtime settings, credential broker, dashboard API, and CDK synthesis.
