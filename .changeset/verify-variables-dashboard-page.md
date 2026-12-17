---
"lgtmoose": minor
---

The dashboard's Verify environments section in Settings now lists each environment's settings with their values and its secret variables by name, and adds, replaces and removes one at a time. It refuses a `VERIFY_LOGIN_` setting before sending it, warns that a setting's value is public, and never shows a secret's value once it's entered.
