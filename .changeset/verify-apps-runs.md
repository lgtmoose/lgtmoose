---
"lgtmoose": minor
---

`@lgtmoose verify` runs repositories with `verify.apps`: it starts one run for each app whose `paths` the pull request changes, and `@lgtmoose verify <app>` starts one app's run. Each run gets its app's image, setup, start commands, ready check, environment, hosts, `blocking` and scenarios, and posts its own comment. With no matching app, the reply says so and nothing runs. A `verify:` block without `apps` works as before.
