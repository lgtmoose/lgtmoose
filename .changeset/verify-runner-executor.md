---
"lgtmoose": patch
---

Groundwork for opt-in verify runs: a versioned scenario format with a fixed action vocabulary (`@lgtmoose/verify-scenarios`), and the executor that starts an app with only its given environment, runs the scenarios in headless Chromium and writes one redacted result with pass, fail and blocked kept apart (`apps/verify-runner`). Nothing runs it yet, so a deployment doesn't change.
