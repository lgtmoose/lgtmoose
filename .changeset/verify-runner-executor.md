---
"lgtmoose": patch
---

Groundwork for opt-in verify runs: a versioned scenario format with a fixed action vocabulary (`@lgtmoose/verify-scenarios`), and an executor (`apps/verify-runner`). The executor starts an app with only its given environment and runs the scenarios in headless Chromium. It writes one result, with pass, fail and blocked kept apart and environment values redacted; its README says which encodings redaction covers and which it doesn't. Nothing runs it yet, so a deployment doesn't change.
