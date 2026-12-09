---
"lgtmoose": patch
---

The verification planner writes scenarios for verify runs only when the deployment has verify runs on and lists the repository in `verify.repos`. With verify runs off, or the repository not listed, a `verify:` block at the base no longer asks for them.
