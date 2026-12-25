---
"lgtmoose": patch
---

Past a spend cap, `@lgtmoose review` on a reviewed commit now decides again when a verify result or an answered finding isn't in the last decision yet. With no room under the cap it calls no model; just under it, a small batch that fits, such as a fix claim's recheck, can still run. On hosted plans, a reply's run that the plan's size limit turns away no longer keeps a missed base change from being noticed.
