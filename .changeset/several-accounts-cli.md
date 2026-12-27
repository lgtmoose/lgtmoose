---
"lgtmoose": minor
---

Store several accounts of your own for one personal provider, such as two Claude plans. `lgtmoose auth <method> --mine --account <name>` adds an account, or replaces the one with that name, up to 5 per provider. Reviews of the pull requests you open use them in order, and move on to the next when one reaches its limit. `auth list --mine` shows them, `auth order --mine <name>...` sets the order, `auth rename --mine` renames one, and `auth remove --mine` takes `--account <name>` or `--all`. Every account must be your own.

Commands without `--account` work as before, with one change: with several accounts stored for a provider, `auth remove --mine` removes nothing until you say which. Update the deployment before you add a second account: an older version uses only the first.
