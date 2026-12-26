---
"lgtmoose": patch
---

A Claude plan limit whose message states a date ("resets Dec 29, 9am (UTC)"), as a weekly limit's does, now keeps the credential out until then rather than for an hour at a time. A date that passed or doesn't exist still gets the hour. A shared provider, like a personal one, now sits out a stated reset for a week at most. Storing a personal credential again ends its wait, so a new account's token is used at once.
