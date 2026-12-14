---
---

`/coworker forget <id> confirm` now forgets a user id Slack doesn't return at all (`users.info` answers `user_not_found`, as for an account removed outright; a deactivated account is still returned): it deletes the rows kept under the user id and says the people list wasn't checked.
