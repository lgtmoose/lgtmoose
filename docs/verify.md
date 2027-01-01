# Verify runs

Opt in per repository to run a pull request's own app in an isolated runner against test or staging environments and surface runtime regressions.

A verify run starts a pull request's own app in an isolated runner, with a named environment, and tests it. Reading a diff can't catch everything: code that reviews well can still break when it runs.

LGTMoose never runs pull request code otherwise. That's a core security property, so verify runs are off by default and need an explicit opt-in at two levels: the deployment and the repository.

> **Status: runs report on the pull request.** On AWS an accepted `@lgtmoose verify` starts the isolated runner ([below](#the-runner)) on the head commit with the named environment's values. When it ends, the run is recorded as passed, failed or blocked, its failed scenarios become findings, and it posts its own comment on the pull request ([Results](#results)). Under docker compose nothing starts the runner yet: an accepted request is recorded as `blocked` with the reason "runner not deployed".

Verify runs are not the same as two other things with similar names:

- **The verifier role** checks the reviewer's findings. It runs no code.
- **`verify_plan`** in `.lgtmoose.yaml` suggests a plan to confirm a change works, in the summary or with `@lgtmoose verify-plan`. It runs nothing.

## Use test or staging credentials only

> **Never store production credentials in a verify environment.** A verify run starts the pull request's own, unreviewed code with the environment's values. That code can read them, and send them to any host the environment allows. Use values for a test or staging system that you'd be willing to rotate after any pull request.

`lgtmoose verify env set` prints this warning and asks before it stores anything. With `--yes` (`-y`) it skips the question, for scripts, but still prints the warning.

## Turning verify runs on

### 1. The deployment

In `lgtmoose.config.ts`, list the repositories that may run, and the egress hosts the deployment approves for their environments:

```ts
verify: {
  enabled: true,
  repos: ["acme/web"],
  hosts: ["api.staging.example.com"],
  images: [
    { name: "node24", ref: "public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:…" },
  ],
},
```

Each repository's owner must be in `allowedOrgs`. Hosts are exact hostnames; GitHub's are refused. Then run `pnpm lgtmoose deploy`.

`images` lists the base images a run's app may start in, at least one and at most 10. Each has a name, a lowercase word of up to 32 characters that repositories use in `verify.image`, and a reference on ECR Public (`public.ecr.aws`), pinned by digest (`@sha256:…`). The image must have an arm64 build, and `/bin/sh`. You approve each one: the pull request's code runs in it. Deploying makes one runner task definition per image, and the image is pulled through an ECR pull-through cache in your account (`lgtmoose-verify/…`). Docker Hub isn't offered: ECR's pull-through cache for it needs a Docker Hub credential stored in Secrets Manager. Many Docker Hub official images are mirrored on ECR Public, under `public.ecr.aws/docker/library/`.

`setupHosts` adds hosts to what a run's setup task may reach, besides the built-in package registries ([Setup tasks](#setup-tasks)): a registry of your own, such as `npm.internal.example.com`. At most 20, exact hostnames; GitHub's are refused. Only the setup proxy allows them, never the run, and they don't count toward the conversation Lambda's 4 KB.

The runner's image is built from the checkout with `images: { source: "build" }` (the default). A release publishes it too, as `lgtmoose-verify-runner`; with `source: "release"` and verify runs on, give its digest in `images.digests.verifyRunner` ([Releasing](releasing.md)).

The conversation Lambda gets both lists in one environment variable, `LGTMOOSE_VERIFY_RUNS`, and Lambda allows 4 KB for all of a function's variables. So `repos` holds at most 50 repositories and `hosts` at most 20, and together they take at most 1536 bytes: the names joined by commas, with a semicolon between the two lists, so each name plus one byte, less one when there are hosts. Fifty repositories of 18 characters, such as `acme/web-dashboard`, and twenty hosts of 26 characters, such as `api-01.staging.example.com`, fit: 50 × 19 + 20 × 27 − 1 = 1489 bytes. Fifty of 20 characters and twenty of 25 don't: 50 × 21 + 20 × 26 − 1 = 1569 bytes. The base images' names go in a second variable, `LGTMOOSE_VERIFY_IMAGES`, at most 10 × 33 bytes. The config check names the limit it passes, and synth fails if the Lambda's environment would still pass 4 KB. The control task gets the repositories alone in the same variable, so the planner writes [scenarios](#scenarios) only for them, and so does the dashboard's API, which lets owners manage only their environments. Synth fails if the dashboard API's environment would pass 4 KB too.

`allowAfterReview: true` lets repositories start a run [by itself after a clean review](#a-run-after-a-clean-review). Left out, none can. Read [what it changes](#a-run-after-a-clean-review) before you set it.

Left out, or with `enabled: false`, the stacks and every command are as before. The review path is too: a `verify:` block at the base doesn't ask the verification planner for scenarios (see [Scenarios](#scenarios)). `@lgtmoose verify` only answers that verify runs aren't turned on, and the help list doesn't show it.

### 2. The repository

On the default branch, and on any other base branch pull requests target, add a `verify:` block to `.lgtmoose.yaml`:

```yaml
verify:
  image: node24
  start:
    - node scripts/build.mjs
    - node server.mjs
  ready:
    url: http://localhost:3000/health
  timeout_minutes: 10
  environment: staging
  hosts: [api.staging.example.com]
  branches: [main]
  blocking: false
```

| Key               | What it is                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`           | The base image the app starts in: a name from the deployment's `verify.images`.                                                                                                 |
| `setup`           | Install commands that run before the app, in their own task with only the package registries ([Setup tasks](#setup-tasks)). 1 to 20, or [`auto`](#setup-auto); none by default. |
| `start`           | Commands that build and start the app in that image, in order.                                                                                                                  |
| `ready`           | How the runner knows the app is up: `{ url: <health URL> }` or `{ port: <number> }`. A URL's host is `localhost`, `127.0.0.1`, `[::1]` or in `hosts`.                           |
| `timeout_minutes` | How long the app may take to start and pass its ready check, the earlier `start` commands included. 1 to 60; 10 by default.                                                     |
| `environment`     | The named environment the run gets. A name, never a value.                                                                                                                      |
| `hosts`           | Egress hosts the app needs. Each must also be in the deployment's `verify.hosts`. GitHub's hosts are refused.                                                                   |
| `branches`        | Base branches whose pull requests may start a run.                                                                                                                              |
| `blocking`        | `true`: a failed run blocks the merge ([Results](#results)). `false` by default: results are advice.                                                                            |
| `trigger`         | `command` (the default): only the comment starts a run. `after_review`: [a clean review](#a-run-after-a-clean-review) starts one too, if the deployment allows it.              |

The block is read from the **tip of the pull request's base branch**, never from the pull request. A pull request that adds or edits `verify:` on its own branch doesn't turn verify runs on, and doesn't change how its own run works: the run uses the base branch's block, and the reply says so. An invalid block never fails a review; `@lgtmoose verify` names its bad keys (the first five, and how many more), or says the file isn't valid YAML, or isn't a file it can read (a directory, a submodule, a symlink out of the repository, or over 1 MB).

When the base branch isn't the repository's default branch, the **default branch's** block, read at its tip, must list the base branch in `branches` too. The run is still set up by the base branch's block: its `image`, `start`, `ready`, `environment` and `hosts` describe the code on that branch, which can differ from the default branch's. The default branch only decides which branches may run at all. For a pull request against the default branch, both are the same block.

```yaml
# On main, the default branch: pull requests against main and release may run.
verify:
  # ...
  branches: [main, release]
```

The full list of keys is in the [configuration reference](configuration.md).

#### Several apps

A repository with more than one app, such as a monorepo, can describe each in `verify.apps`, to verify each in a run of its own.

```yaml
verify:
  image: node24
  setup: [npx --yes pnpm@10 install --frozen-lockfile]
  branches: [main]
  apps:
    - name: web
      paths: ["apps/web/**", "packages/ui/**"]
      start: [npx --yes pnpm@10 --filter web dev]
      ready: { url: http://localhost:3000/health }
      environment: staging
      hosts: [api.staging.example.com]
    - name: api
      paths: ["apps/api/**"]
      image: python312
      setup: [pip install -r apps/api/requirements.txt]
      start: [python -m api]
      ready: { port: 8080 }
      environment: qa
      blocking: true
```

- **`apps` or a top-level `start`, never both.** With `apps`, the top level keeps `branches`, which still decides which base branches may run, and may set `image`, `setup`, `timeout_minutes` and `blocking` as every app's defaults. A top-level `start`, `ready`, `environment` or `hosts` is refused: each goes on an app.
- **Each app** has a `name`, `paths`, `start`, `ready` and `environment`, and may set `hosts`, and its own `image`, `setup`, `timeout_minutes` or `blocking` in place of the top level's. An app needs an `image`, its own or the top level's.
- **Names** are lowercase letters, digits and hyphens, up to 32, starting with a letter, and unique in the block. `plan` and `all` are reserved.
- **`paths`** are 1 to 20 globs for the app's files, each at most 200 characters and not blank.
- **At most 10 apps.** Each app's ready URL host must be `localhost`, `127.0.0.1`, `[::1]` or in that app's own `hosts`, and each of its hosts must be in the deployment's `verify.hosts`.

The official Node 24 images have no `pnpm`, which is why the example runs it with `npx` ([Programs on the `PATH`](#programs-on-the-path)).

A block without `apps` reads as it always has.

**Which apps run.**

- **`@lgtmoose verify`** starts one run for each app with a `paths` glob that matches at least one file the pull request changes. A renamed file counts at its path before as well as after. Globs match as the other path globs in `.lgtmoose.yaml` do, dot files included, so `apps/web/**` matches `apps/web/.env.example`.
- **`@lgtmoose verify <app>`** starts that app's run only, such as `@lgtmoose verify web`, whether or not the pull request changes its files. A name that isn't one of the base branch's apps gets a reply naming the apps it has, and nothing is recorded. So does an app name on a block without `apps`: comment `@lgtmoose verify` alone there.
- **No app matches.** When the pull request changes no file in any app's `paths`, the reply says so and names the apps, and nothing is recorded. Name one with `@lgtmoose verify <app>` to run it anyway.
- **Too many files.** When the pull request changes more files than GitHub lists (3,000), or its files can't be read, a bare `@lgtmoose verify` can't tell which apps it changes: it starts nothing and asks for an app by name.

**Each app's run is its own.** The request records one run for each app to run, every one before any starts, each with its app's name, image, setup, start commands, ready check, environment, hosts and `blocking`, under the comment's request key. Only then does each start. A redelivered comment records nothing new: each app's run is found again, and starting one that's already started does nothing. The deployment must approve each app's hosts and image, for every app to run, before any is recorded. Each run reserves its own runner compute against the repository's verify budget ([Runner compute](#runner-compute)), and posts its own comment, which names the app ([Results](#results)). With `blocking: true`, at the top level or on the app, a failure of that app's run blocks the merge: the decision counts every open blocking verify finding, whichever app's run raised it.

**Scenarios per app.** Each run takes its own app's scenarios from the head's plan ([Scenarios](#scenarios)). The planner writes scenarios only for the apps it judges the pull request changes, and may leave out one that a bare `verify` runs, or that `verify <app>` names: that app's run is then recorded as `blocked` (`no_app_scenarios`), and nothing starts for it. The other apps' runs go on.

**Signing in per app.** The planner is told each app's `VERIFY_LOGIN_*` names, read from that app's own `environment` ([Signing in](#signing-in)), and an app's scenarios may sign in only with its own app's names: a scenario that names another app's variable is dropped. An app whose environment has none, or whose names can't be read, gets none, and its scenarios are written and checked without them; the other apps keep theirs.

Not covered:

- **Several apps in one run, and apps that talk to each other on loopback.** Each app starts alone in its own runner.
- **Runs started any other way.** Only the `verify` comment and, where both settings allow it, [a clean review](#a-run-after-a-clean-review) start runs. Nothing starts them on a push.

### 3. The environment

Store the environment's variables with the CLI, from a `.env` file or a hidden prompt:

```bash
pnpm lgtmoose verify env set acme/web staging --from-file .env.staging
```

```bash
pnpm lgtmoose verify env list acme/web
```

```bash
pnpm lgtmoose verify env remove acme/web staging
```

Or store one variable at a time, as a setting or a secret ([Settings and secret variables](#settings-and-secret-variables)):

```bash
pnpm lgtmoose verify env var set acme/web staging API_URL --value https://api.staging.example.com
pnpm lgtmoose verify env var set acme/web staging VERIFY_LOGIN_PASSWORD --secret
pnpm lgtmoose verify env var unset acme/web staging API_URL
```

- **Where they're stored.** On AWS, each environment is one Secrets Manager secret, `lgtmoose/verify/<owner>/<repo>/<env>`, in the deployment's region, holding a JSON object of variables. Under docker compose, add `--secrets-dir deploy/compose/secrets/verify`: each environment is a file there, its secret's name with `/` written as `__` (`lgtmoose__verify__acme__web__staging`), mode 0600, in a directory of mode 0700: `set` makes it so, also when the directory was already there.
- **Values are never shown.** The CLI reads them from the file or a prompt without echo, and never prints or logs them. Errors about a `.env` file give the line number and, where it helps, the variable's name; never a value. `list` shows each environment's variable names only, except settings, which are public values: on AWS from the secret's tags, without reading the secret. Under docker compose, a file `list` can't read as an environment is skipped with a warning that names the file, never its contents, and the others still list. It also warns about each temporary file an interrupted `set` left in that directory, by name and without reading it: such a file may hold values, so delete it.
- **Limits.** An environment holds at most 100 variables and 32 KB. A `.env` file with more is refused whole; the prompt refuses a name past the 100th and asks you to press Enter to finish. A variable's name is letters, digits and underscores, not starting with a digit, up to 128 characters; `__proto__`, `constructor` and `prototype` work too.
- **`set` replaces** the whole environment. It refuses a repository that isn't in `verify.repos`, and refuses everything while verify runs are off. `list` and `remove` work for any repository, so environments left from a repository that's no longer listed can still be removed.
- **Sign-in variables.** Variables whose names start with `VERIFY_LOGIN_` (`VERIFY_LOGIN_EMAIL`, `VERIFY_LOGIN_PASSWORD`) are the only values a scenario may type into the app ([Scenarios](#scenarios)). Use a test account's details, with only the rights the scenarios need. Setting an environment, with the CLI or the dashboard, also tags the secret with these names alone, never their values.
- **`remove`** on AWS schedules the secret for deletion after 7 days; `set` before then restores it with the new values. Removing one that's already scheduled leaves the earlier schedule as it is, and says so. Under docker compose it deletes the file at once.

The dashboard can set, list and remove them too, on the **Settings** page or through its API, for an owner of the repository's org, on AWS once the deployment has verify runs on. Its whole-environment form also replaces the environment's own secret, and it shows that secret's names only. See [Verify environments](dashboard.md#verify-environments).

`.env` files take one `NAME=value` per line, with an optional `export`, `#` comments, and double-quoted (with the escapes `\n`, `\r`, `\t`, `\"` and `\\`; any other backslash is kept as it is) or single-quoted values. Multi-line values aren't read.

#### Settings and secret variables

An environment can also hold variables stored one at a time (NIC-1910), beside its own secret, so changing one doesn't mean entering them all again. `lgtmoose verify env var set` and `unset` write them, and `list` shows them. The dashboard's **Settings** page and its API list, add, replace and remove them one at a time ([Verify environments](dashboard.md#verify-environments)): the page shows settings with their values and secret variables by name only. Runs and the verification planner read them.

- **Settings** are public values, such as a URL or a feature flag. On AWS each is an SSM Parameter Store `String` parameter, `/lgtmoose/verify/<owner>/<repo>/<env>/<NAME>`; under docker compose, a file in a settings directory (`<settings dir>/lgtmoose__verify__<owner>__<repo>__<env>/<NAME>`). A setting can be read back, is at most 4 KB, can't be empty, can't hold `{{` followed later by `}}` (SSM reads that as a reference to another parameter), and is never a `VERIFY_LOGIN_` variable.
- **Secret variables** are one Secrets Manager secret each, `lgtmoose/verify/<owner>/<repo>/<env>/<NAME>`, tagged `lgtmoose:kind` `verify-environment` and `lgtmoose:variable` with its name; under docker compose, a file in `secrets/verify/variables/lgtmoose__verify__<owner>__<repo>__<env>/<NAME>`. A secret variable can't be empty. They're listed by name only, never read back by the stores, and removing one schedules its deletion after 7 days, as for an environment.
- **One place per name.** A name is the environment's own secret's, a setting or a secret variable, never two: storing one, or the whole environment with `lgtmoose verify env set`, refuses a name another place has (`set` names the names that are already settings or secret variables), and an environment holds at most 100 variables across all three. `set` lists the environment's settings and secret variables first, so on AWS it needs `ssm:GetParametersByPath` on `/lgtmoose/verify/` and `secretsmanager:ListSecrets`; if it can't list them, it stores nothing. The environment's own secret's names come from its tag, which may not hold every name, so a run checks again: a name stored in two places blocks the run (`env_unreadable`, naming the variable, never a value).
- **Runs** merge the three. Once an environment has any setting or secret variable, the limits above (100 variables, 32 KB) hold for the merged variables; for one stored only as its own secret, its variables and blocked reasons are as before. A failure to list settings or secret variables fails the step, which the workflow retries. A run whose environment has none of the three is blocked as before (`env_unreadable`). A listed secret variable that can't be read fails the step, which the workflow retries, as any other read error does. An environment's own secret scheduled for deletion is left out when the environment has settings or secret variables.
- **Sign-in names.** A `VERIFY_LOGIN_` secret variable is a sign-in variable too: the verification planner is told its name, read from the secret's name, never its value.

With the CLI:

- **`var set <owner/repo> <env> <NAME>`** stores a setting, or with `--secret` a secret variable, replacing it if it's already that kind; a name stored in another place is refused until you remove it there. It refuses a repository that isn't in `verify.repos`, and everything while verify runs are off, as `set` does. A `VERIFY_LOGIN_` variable is always a secret: without `--secret` it's refused and the message says to add it. It warns that a setting is shown to anyone who can list the environments, or that a secret must be a test or staging credential, and asks before storing, unless you add `--yes`.
- **The value.** A setting's comes from `--value <value>`, or a prompt that shows what you type. A secret's comes only from a prompt without echo or piped in on stdin with `--value-stdin` (which needs `--yes`, drops one trailing newline, and is refused when stdin is a terminal, where what you type would show on screen: leave it out to be asked without echo): never from the command line, which shell history keeps. A secret's value is never printed or logged.
- **`var unset <owner/repo> <env> <NAME>`** deletes a setting at once, or on AWS schedules a secret variable's deletion after 7 days (under docker compose it deletes the file at once), after asking unless you add `--yes`. Like `remove`, it works for a repository that's no longer in `verify.repos`. A name in the environment's own secret isn't unset: `set` and `remove` change that secret whole. On AWS a secret variable scheduled for deletion isn't listed, and `var set` before then restores it with the new value.
- **`list`** shows each setting with its value, as JSON, and secret variables by name only, under their environment, beside the environment's own secret's names; an environment stored only the old way keeps its one line. If settings or secret variables can't be listed (on AWS, without the rights to SSM Parameter Store or Secrets Manager), it warns and lists the rest. (`set` doesn't: it stores nothing when it can't list them.)
- **Docker compose.** With `--secrets-dir deploy/compose/secrets/verify`, secret variables go in its `variables/` directory and settings in `deploy/compose/settings/verify`: `settings/verify` beside the secrets directory's `secrets/`, or `--settings-dir <dir>`. `list` also warns about each temporary file an interrupted `var set` left there, by name and without reading it: delete it.

#### After a rename or a move

What verify runs use goes by the repository's name, and doesn't follow the repository to a new name or owner. Verify runs stop until whoever runs the deployment sets them up again under the new name:

1. List the new name in `verify.repos`, in place of the old one, and deploy.
2. Set each environment again with `lgtmoose verify env set <owner/repo> <env>`, and its settings and secret variables with `lgtmoose verify env var set`. The values can't be copied from the old name with LGTMoose: have them at hand.
3. Push a commit to each open pull request to verify: its review writes [scenarios](#scenarios) under the new name. Those from before the rename were stored under the old one.
4. Remove what's left under the old name with `lgtmoose verify env remove` and `lgtmoose verify env var unset`.

## Who may start a run

Comment `@lgtmoose verify` on the pull request, with nothing after it but, with [`verify.apps`](#several-apps), one app's name: `@lgtmoose verify plan` gets the help text, not a run (`verify-plan` is another command). It's accepted only when all of these hold, checked in this order:

1. The deployment turned verify runs on.
2. The pull request is open.
3. The deployment lists the repository in `verify.repos`.
4. The pull request comes from a branch of the same repository, not a fork.
5. The commenter has write access to the repository. Only the commenter's access is checked, not the pull request author's.
6. The base branch's tip has a valid `verify:` block.
7. That block lists the base branch in `branches`.
8. When the base branch isn't the default branch: the default branch's tip has a valid `verify:` block that lists the base branch in `branches` too.
9. With `verify.apps`, the apps to run are known ([Several apps](#several-apps)): the one the comment names, which must be one of the block's, or else the apps whose `paths` the pull request changes. Without `apps`, the comment names no app.
10. The deployment approves every host the base branch's block lists, for each app to run.
11. The deployment lists the base image each app to run names in `verify.images`.

Otherwise the reply says which one didn't hold, and nothing is recorded. In shadow mode, the reply and the reaction are logged instead of posted, as for other commands.

An accepted request is recorded in the `verify_runs` table: the head commit, the base branch and the commit its block was read at, who asked, the environment's name (never its values), what the run is given (the base image and start commands, the ready check and its timeout, and the hosts), whether it's blocking, the app ([Several apps](#several-apps); empty without `apps`), and the status. One comment records one run for each app it runs, and starts each once, even if it's delivered again.

### A run after a clean review

A verify run can also start by itself when a review ends clean. It's off unless both say yes:

- the deployment sets `verify.allowAfterReview: true` in `lgtmoose.config.ts`, and you deploy;
- the repository's `verify:` block has `trigger: after_review`, on the pull request's base branch and, when that's another branch, on the default branch too. `trigger: command`, the default, leaves runs to the comment. With `verify.apps`, `trigger` goes at the top level.

```yaml
verify:
  # ...
  trigger: after_review
```

> **Code that nobody has read then runs with your app's test credentials.** With the comment, a person with write access decides that a commit may run. Here no one does. The clean review isn't a defence: it looks for bugs, and a model can be fooled or miss something. So:
>
> - give the environment throwaway test accounts that can do little and that you can delete at any time. Runs can overlap (your own `verify` beside an automatic run, an old head's run still going after a new push, several pull requests at once), so the accounts must cope with that;
> - keep `hosts`, and the deployment's `verify.hosts`, as short as you can: the code can send what it reads to any host there;
> - leave this off where an environment holds anything you wouldn't show to everyone who can push.

**When one starts.** All of these hold, read again after the review is posted:

- The review succeeded, read code, left no file unread and approved or commented. None of the pull request's findings blocks the merge, and it didn't flag a prompt injection. One that only waits for a person's approval counts as clean. A run that reads no code, such as one after an override or a verify result, starts none. So a verify run never leads to another.
- The head is still the commit that was reviewed, on an open pull request that isn't a draft, from a branch of the same repository.
- The author is a person with write access, and so is whoever pushed the head commit, by the branch's newest entry in GitHub's activity. A bot, a workflow, an unknown account or an entry for another commit starts none.
- Everything `@lgtmoose verify` needs, from the branches to the images and hosts ([above](#who-may-start-a-run)).

Prepare checks the head, the author and the pusher again just before the run starts. In shadow mode, and under docker compose, none starts.

**Only the latest push is checked.** Once a person pushes on top, the whole head runs, with any commits a bot or a workflow pushed before. So does a branch that a person creates from a bot's commit.

**A coding agent that pushes with a person's credentials counts as that person.** GitHub shows the person, and LGTMoose can't tell them apart.

**One run for each commit and app.** An app that already has a run at the head is skipped, whoever asked for that one. A run you asked for that was `blocked` doesn't count. A `blocked` automatic run does: it uses up the head's only one, so ask with `@lgtmoose verify`. Your own `@lgtmoose verify` always works as it does without this setting, also on a commit that already had an automatic run. When you ask at the same moment as an automatic run starts, both can run.

**Approval doesn't wait.** The review is posted first, and a clean one can approve. With `blocking: true`, a run that fails later makes the decision again and can take the approval back, but the pull request can be merged in between, by auto-merge too. To make a merge wait for the run, don't rely on this.

**After a failed blocking run, no automatic run starts.** With `blocking: true`, its open findings keep later reviews from being clean, so a push with the fix starts none. Comment `@lgtmoose verify` to check the fix, or [decline the finding](#declining-a-finding).

**The cost.** Each run reserves runner compute against the same monthly budget as a run you ask for ([Runner compute](#runner-compute)). When the budget is used up, neither kind starts.

**When nothing starts.** Nothing is posted, as nobody asked. An automatic run that's recorded but blocked before it starts posts no comment either; its reason is in `verify_runs`. Look in the logs:

- **Control task:** `automatic verify run asked`, or `automatic verify run not asked` with the error, when the job couldn't be queued. The review isn't affected.
- **Conversation Lambda:** `conversation`, with `kind: "verify_after_review"`, `started`, and when it's false a `reason`: what wasn't clean, `trigger` (a setting is missing), `verify_block_unread`, a code such as `head_moved` or `pusher_not_a_person`, or the reply `@lgtmoose verify` would have given. `started: true` can also mean that it only found the head's earlier automatic run, also a `blocked` one, and started nothing new.
- **Either one:** `automatic verify run: GitHub couldn't be read`, with GitHub's `status` or the `error`. With the reason `pusher_unread`, the App couldn't read the repository's activity (`GET /repos/{owner}/{repo}/activity`), and no automatic run can start until it can. With `pull_unread`, it couldn't read the pull request. **Check for this line first after you turn the setting on.**

**Not tested yet.** These need a live deployment:

- that the App's own token can read the activity endpoint;
- who GitHub names for a push made with a deploy key;
- who GitHub names for a push made with a workflow's own token.

What can't be read, or names no person, starts no run.

### What a run does

On AWS the run is recorded as `queued`, and the conversation Lambda starts its execution of the verify workflow (named for the run, so a redelivery starts nothing new):

1. **Prepare.** The control task first reads the run's environment secret, `lgtmoose/verify/<owner>/<repo>/<env>`. A secret that doesn't exist, for example one never set with `lgtmoose verify env set`, or one that isn't a JSON object of variables, blocks the run (`env_unreadable`, with the AWS error's name and how to set the environment up, or what's wrong with it, never a value), and nothing is reserved or started. Any other read error, such as throttling, the network or access, fails the step instead: the workflow retries it, and if it still fails, finish deletes the input and settles the run's reservation at 0. So a lasting misconfiguration, such as `AccessDeniedException`, `DecryptionFailure`, or `InvalidRequestException` for a secret scheduled for deletion, ends as `blocked` with "the run failed (Lgtmoose.VerifyRunPrepareFailed) and left no result", which doesn't name it. The AWS error's name is in the control task's log (`verify run prepare failed`), and in the cause of the failed Prepare step in the execution's Step Functions history. Then it reserves the run's runner compute against its repository's verify budget ([Runner compute](#runner-compute)); a run that would pass it is recorded as `blocked` with the reason "verify budget reached for this repository", and nothing starts. Then it clones the head commit with the GitHub App's token, removes `.git`, and stores the checkout as `runs/<run>/checkout.tar.gz` in the artifact bucket, as a review does. With `setup` commands, it writes the setup input beside it (`runs/<run>/verify-setup.json`: the commands, never an environment value). It makes a random nonce for the run and records it in `verify_runs`, writes the runner's input beside the checkout, with the environment's values and the nonce in it, and the run becomes `running`. The runner never clones and never holds a token.
2. **Setup**, only for a run with `setup` commands ([Setup tasks](#setup-tasks)). The presign Lambda signs the setup task's URLs: GETs for the checkout and the setup input, and a PUT for its packed `/work` (`runs/<run>/verify-work.tar.gz`), never the run's input or result. The workflow starts the setup task of the run's base image, looks at it every 30 seconds, and stops it (ECS `StopTask`) when it has stopped, when ECS no longer describes it, or 30 minutes after its start: setup's 20 minutes and 10 for the task to start. Only when its carrier exits 0, `/work` uploaded, does the run go on. Otherwise the run is recorded as `blocked` with a reason: "a setup command failed", "setup's /work is past 4 GiB packed", "setup outlived its 20-minute limit", "the setup task didn't start", "no setup task for this base image", or "the setup task failed" for anything else. Why a command failed is in the setup task's log, not the comment.
3. **The runner's URLs.** The presign Lambda signs a GET for the checkout (after setup, for the packed `/work` instead), a GET for the input, and a PUT for the result (`runs/<run>/verify-result.json`), each for that run's object only, valid for 50 minutes. They're the runner task's only way into the bucket.
4. **The runner.** The workflow picks the runner task definition for the run's base image, from a fixed list in its definition, and starts it with no task role ([Security](#security)), with those URLs and nothing else: the two GETs go to the fetch container, the PUT to the executor ([The runner](#the-runner)). The fetch container downloads the checkout, or unpacks setup's `/work` into `/work`, and the input; the app container runs the start commands with the environment's values; and the executor waits for the app to be ready, carries out the scenarios, copies the input's nonce into the result, and uploads it. If ECS starts no task, for example for lack of capacity, the run is recorded as `blocked` with the reason "the runner task didn't start"; a base image with no task definition, because the deployment no longer lists it, with "no run task for this base image".
5. **The stop.** The workflow looks at the task every 30 seconds. When the task has stopped, when ECS no longer describes it, or when it outlives its time limit plus 10 minutes for its start, the workflow stops it (ECS `StopTask`). It stops it after every run, also one that ended on its own. It stops only the task its start returned: if a start is retried after a server error, or times out after ECS started a task, that other task is never looked at or stopped, and only the runner's own time limit ends it.
6. **Finish.** The control task deletes the run's input, which holds the environment's values, and the setup input and packed `/work` (the bucket's lifecycle rule deletes them later if this fails), and settles the run's reservation at its tasks' time as ECS reports it, the setup task's included ([Runner compute](#runner-compute)). Then it records a run that was blocked, with the runner's reason, or when there's no result or it can't be read. A result without the run's nonce, or with another, is recorded as `blocked` (`result_unverified`), and raises or closes no finding. A run the runner completed is recorded as `failed` when a scenario failed, `passed` when every scenario passed, and else `blocked`. Then it posts the run's comment ([Results](#results)), and after a completed run with `verify.blocking` asks for the pull request's decision again on the job queue. The control task role may send to that queue wherever the verify workflow is deployed; only the finish steps are given its URL, and the review's post step with `verify.allowAfterReview`.

The input the runner gets, from the base branch's block:

- **The app.** The `start` commands run in the base image `image` names, in the checkout; the last one starts the app, and the ones before it run first, to completion. A run recorded before `image` named a base image is recorded as `blocked`. In the run task, the earlier commands run in the app's container as part of starting it, so their time counts against `timeout_minutes`, and one that fails is reported as `app_exited` or `app_not_ready`, not `setup_failed`. The app is given no proxy setting: installs that need a registry go in `setup`. The app's home and caches are under `/work/home` (the same variables as the setup task's), where setup left them, or empty without setup.
- **Ready.** A `ready.url` must be `http` on `localhost`, `127.0.0.1` or `[::1]` for now; anything else is recorded as `blocked`. `ready.port` is checked on `127.0.0.1`. The ready wait is `timeout_minutes`, at most 30 for now; the whole run gets 10 more minutes for the scenarios, at most 40 in all.
- **The scenarios** are the ones kept with the head's verification plan ([Scenarios](#scenarios)), for the run's app with `verify.apps`. A head with none is recorded as `blocked` and nothing starts.
- **The environment.** The input's `env` holds the environment's variables, which the control task read at prepare. The input is the run's own object in the artifact bucket until finish deletes it, and in the task only fetch and the executor mount the volume it's downloaded to. Fetch sets the values for the app in its start script. The runner redacts every value from its result. The result JSON is kept with the run's artifacts.

The reply says the run started. When the run ends, at prepare or at finish, it posts its own comment ([Results](#results)). Its status is in `verify_runs`, and its result in the artifact bucket.

**Deploys while runs are in flight.** A deploy can change what a run under way depends on:

- **The runner's names.** An execution keeps the workflow definition it started with, but starts the latest revision of the task definition. So it passes its old overrides: the container names (`fetch` and `executor`, and setup's `setup-fetch` and `carrier`) and the environment variable `LGTMOOSE_VERIFY_URLS`. A deploy that renames one fails the runs that haven't started that task yet: they're recorded as `blocked`, never passed. Comment `@lgtmoose verify` again after the deploy.
- **The planner's answer.** The control task and the sandbox both check the verification plan strictly. While a deploy replaces them, two different versions can disagree about its fields, and a head of a repository that uses `verify.apps` can be left with no plan, so its verify runs are `blocked`. The next push makes one, and so does `@lgtmoose verify-plan`.

### Runner compute

Each run's runner task is counted in the spend ledger (`spend_ledger`, as rows of kind `verify_compute`) against its repository's verify budget: `budgets.verifyPerRepoMonthlyUsd` in the deploy config, 20 USD per repository per UTC calendar month by default. It's a separate budget: model spend doesn't count toward it, and runner compute doesn't count toward the model caps. Reviews are never held up by it.

- **Reserve.** Prepare reserves the run's longest time, its limit and the 10-minute start-up allowance, at the run task's price (2 vCPU and 4 GB on ARM Fargate). With `setup` commands, it also reserves the setup task's 30 minutes, its 20 and the start-up allowance, at the same price. If the repository's runner compute this month would pass its budget with it, the run is blocked and its comment says "verify budget reached for this repository". The check and the reservation happen under the spend ledger's lock.
- **Settle.** Finish replaces the reservation with the tasks' time as ECS reports it, from the start of each one's image pull to its stop, the setup task's and the run task's added. It never uses the runner's own timing or result: the pull request's code runs in that task. A run whose start step failed settles at 0, as the workflow names no task, or at the setup task's time alone. If ECS started a task anyway, for example when the start timed out or was retried, that task's time isn't counted. While ECS reports no stop yet for either task, or can't be asked, the reservation stands. So does one a run's crash left behind: nothing settles it later.
- **Price.** The run task's price is Fargate's on-demand list price for the deployment's region, read from the AWS Pricing API (`pricing:GetProducts`, at its us-east-1 endpoint, through the VPC's NAT) once per control task. If it can't be read, a built-in price above Fargate's list prices is used, so the estimate errs high. Ephemeral storage, data transfer and image pulls aren't counted.

For a base branch that isn't the default branch, the row doesn't keep the default branch's commit whose block listed the base branch. That check only decides whether the run may start; the run is set up entirely from the base branch's block, whose commit the row keeps. Keeping the other commit would need another database migration, so it's left for when results are posted.

## Results

A run that ends posts one comment on the pull request, as the installation the pull request's row records. In shadow mode the comment is logged instead. It's posted once: only the step that records the run's end posts it, and a failed post is logged, not tried again. The comment shows:

- whether the run passed, failed or was blocked, on which commit, and why when it was blocked;
- that it started by itself, for [a run after a clean review](#a-run-after-a-clean-review);
- how many scenarios passed, failed and were blocked;
- the failed scenarios, by ID, and how to decline one;
- the blocked scenarios, by ID, each with the runner's reason code, such as `app_not_ready` or `host_refused`. A blocked scenario never counts as a pass or a failure;
- whether this run's findings block the merge (`verify.blocking` when the run was accepted).

The runner's result is untrusted. Only the executor can upload it, and finish checks it carries the run's nonce, but the app it tests shapes what's in it: its output, its pages' text and errors, and whether its scenarios pass. So the comment shows only counts, scenario IDs in the scenario format (lowercase kebab-case), and the runner's own reason codes. It never shows a scenario's title or message, its steps, the page's errors, a screenshot or the app's output. Anything else in the result is left out: a blocked scenario whose ID isn't in the scenario format is shown as "a scenario that couldn't be read", and a reason that isn't one of the runner's codes isn't shown.

Each failed scenario becomes a finding, raised by the verify run, with no file or line. It carries the scenario's steps and the page's console and network errors, which the runner redacted of the environment's values, never a screenshot or the app's output. `lgtmoose findings` and the dashboard list it with LGTMoose's own findings. It closes when a later verify run on the pull request passes the same scenario ID (a new plan, after a push or a base branch change, may use other IDs), or when a person declines it from the dashboard, with `lgtmoose findings ack` or with a comment (below). It can't be marked fixed: no review checks it again.

### Declining a finding

Comment on the pull request, at the start of a line, with the scenario's ID from the run's comment and a reason:

```text
@lgtmoose decline checkout-flow The test shop has no stock
```

With `verify.apps`, put the app first: `decline web/checkout-flow …`. The app can be left out while only one app has a finding with that ID. A finding from before the repository had `verify.apps` has no app name: once an app has a finding with the same ID, decline the older one from the dashboard or with `lgtmoose findings ack`.

- **Who may.** The dashboard's rules apply: write access, and the pull request's author can decline a blocking finding only when [`decline.blocking_by`](commands.md#who-may-clear-a-finding-that-holds-the-merge) lets them. Unlike the dashboard, it doesn't ask whether the person is a member of the organization, as other commands don't. When GitHub can't say what someone may do, it's refused.
- **Edited comments are refused,** since GitHub doesn't say who edited them. Post a new one.
- **The reason** is one line of at most 2,000 characters, stored as a dashboard decline's is, and outcome learning reads it the same way.
- **What follows** is the same as after a dashboard decline. The finding stays declined whatever later runs find. The decision already made on this commit doesn't change by itself: the next review leaves the finding out, and `@lgtmoose full review` asks for one now.
- **An ID the comment doesn't list.** The run's comment names at most 20 failed scenarios. `lgtmoose findings` and the dashboard show the rest.

**The decision.** By default a verify run doesn't change the review's decision: its findings are should-fix findings that no decision counts. With `verify.blocking: true` at the base when the run was accepted, its findings are raised as blocking, and each open one counts as a blocking finding in the review's decision, with a reason in the summary. The decision counts each finding at the severity it was raised with, not the current setting: turning `verify.blocking` off doesn't release open blocking findings. A later verify run that passes the scenario closes one, a later run that fails it again raises it at that run's setting (as should-fix, which no longer blocks, once `verify.blocking` is off), and a person can decline it.

**The decision follows the run.** When a run with `verify.blocking`, or any run that closes a blocking finding or raises it again as should-fix, completes for the pull request's head, and that head was reviewed, finish asks for the decision again: it queues the claims-only run `@lgtmoose override` uses, which reviews no code. Its post makes the decision from the head's own findings, the named checks and the open blocking verify findings, then updates the LGTMoose check run, the summary and the status label. When the decision's event isn't that of LGTMoose's latest review on the pull request, it also posts a review with the new decision, even with no new finding: a run that closes the last blocking finding posts the approval, or a comment when should-fix findings remain or approval is held, so the latest review states the current decision. A comment doesn't replace an earlier request for changes on GitHub, so after posting one LGTMoose dismisses its own standing request for changes (see [Our request for changes after a comment](commands.md#our-request-for-changes-after-a-comment)). When the event and the reason approval is held are the same, it posts no review. So a blocking failure turns the check red, and a later run that passes the scenario clears it, without waiting for a push. In shadow mode it's recorded, as any run is, and nothing is posted.

Not covered:

- **The same event, other findings.** A decision made again with the same event as the latest review, and the same reason approval is held, posts no review: a request for changes that now counts fewer blocking findings still counts the closed ones in its headline until the next review. The summary has the current ones.
- **An older head, or one not reviewed yet.** A verify run for a commit that's no longer the pull request's head changes nothing. On a head that isn't reviewed yet, the review counts the findings when it posts.
- **A spend cap.** The decision calls no model, so it's still made past a spend cap. A workspace's own budget can stop it ([What happens at a cap](costs.md#what-happens-at-a-cap)), and the check then stays as it was until the next review. The run never lifts the pull request's own caps.
- **An author with no personal credential any more.** When the access policy needs the author's own credential and they've removed it since the review, the decision run is turned away. The check stays as it was, and the pull request gets [the credentials comment](access.md#the-credentials-comment), though nobody asked for that run.
- **`@lgtmoose review` for other changes.** On a head that's already reviewed, it decides again when a verify run of that head raised, closed or lowered a blocking finding since the last decision, say because the decision run didn't start. It doesn't for a declined verify finding, or for a run of an older head. A workspace's budget can stop it too, and a head reviewed in shadow mode needs `@lgtmoose full review` once live.
- **No review thread.** A verify finding has no inline comment, so it can't be resolved on GitHub. [Decline it](#declining-a-finding) instead.
- **Renamed scenarios.** Findings match by scenario ID only. If the planner renames a scenario, its finding stays open until a person declines it.

## The runner

With verify runs on, `pnpm lgtmoose deploy` adds the runner: a Fargate task per base image, apart from the review sandboxes. Each task has three containers, which share the task's network (one `localhost`) and a `/work` volume:

- **fetch** runs the runner image ([`apps/verify-runner`](https://github.com/lgtmoose/lgtmoose/blob/main/apps/verify-runner/README.md)). It downloads the checkout and the input with the run's two GETs, writes the app's start script to `/work/run`, and exits.
- **app** runs the base image, as uid 10001 with every Linux capability dropped, once fetch has exited successfully. It runs the start script with `sh`, which runs the `start` commands in the checkout, and writes the app's output and exit code to `/work/run`. It's given no URL, and no proxy setting.
- **executor** runs the runner image, with Node, git and Playwright's Chromium headless shell. It waits for the app to be ready, carries out the scenarios, and uploads the result with the run's PUT. The task stops when it exits.

- **Its own task.** Its own task definitions (`VerifyRunTaskDefinitionArns` in the Workflow stack's outputs, a JSON map from base image name to task definition) and execution role, shared with no other task. It runs in the sandbox subnets, which have no route to the internet, with its own security group (`VerifyRunnerSecurityGroupId`) and no public IP.
- **No task role.** Its task definitions have no task role, so no container in the task gets AWS credentials: not a verify environment, a GitHub token, a model or provider credential, the database or the artifact bucket. Its execution role only pulls its images, the base images through the pull-through cache, and writes its logs, and reads no secret. The checkout and the input reach the fetch container through the run's presigned GETs, and the result leaves the executor through its presigned PUT ([What a run does](#what-a-run-does)).
- **Limits.** 2 vCPU, 4 GiB of memory and 30 GiB of disk. The runner stops the app and exits when the input's `limits.totalTimeoutMs` runs out, and the task stops when it exits. The verify workflow also stops it from outside, after every run and when it outlives that limit, but only the task its start returned ([What a run does](#what-a-run-does)). An execution stopped by hand (StopExecution) doesn't stop its task: the runner's own limit still ends it. Every container's root filesystem is read-only; `/work` and each container's `/tmp` go with the task, so nothing persists from one run to the next. The executor mounts `/work` read-only.
- **Its own egress.** Its security group reaches only its own egress proxy, the VPC endpoints (to pull its images and write logs) and S3 through the gateway endpoint. Nothing can connect to it. The verify egress proxy (`verify-egress-proxy.lgtmoose.internal`, `VerifyProxyUrl` in the Proxy stack's outputs) is the same proxy as the review sandboxes', run as a separate service with its own security group and its own allowlist: `verify.hosts`, exact names, on 443, and nothing else. The review proxy's model API hosts are never added to it automatically, and the config refuses GitHub's hosts in `verify.hosts`; it doesn't refuse a model API host you list there. It refuses every other host and logs it, counted as the `VerifyEgressBlocked` metric. Nothing from `verify.hosts` is added to the review proxy's allowlist, but a host you also list in `extraEgressHosts` is allowed by both. The runner can't reach the review proxy. With no `verify.hosts`, there's no verify proxy, and the runner has no way out at all.

The proxy allows all of `verify.hosts` to every run. A run's own `hosts`, from its `verify:` block, are checked against that list when the run is accepted, but the network doesn't narrow a run to them. On AWS, requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket; the config doesn't reject such a host.

### Setup tasks

With verify runs on, deploying also adds a setup task per base image, for a repository's install commands, apart from the run (NIC-1382). The verify workflow starts one before each run whose `verify:` block has `setup` commands ([What a run does](#what-a-run-does)), in the sandbox subnets with no public IP. The run starts only after it has stopped and only from what it uploaded. Each task has three containers, which share a `/work` volume:

- **setup-fetch** runs the runner image. It downloads the checkout and the setup input (the setup commands, never an environment value) with its own two presigned GETs, unpacks the checkout into `/work/checkout`, writes the setup script to `/work/run`, and exits. If any of that fails, nothing else in the task starts.
- **setup** runs the base image, as uid 10001 with every Linux capability dropped and a read-only root filesystem, once setup-fetch has exited successfully. It runs the setup commands in the checkout with `sh`, the first that fails ending them, then writes their exit status to `/work/run`. Its home and the caches base images otherwise keep on their read-only root filesystem are under `/work/home` (`HOME`, `XDG_CACHE_HOME`, `GOPATH`, `GOMODCACHE`, `CARGO_HOME` and `GRADLE_USER_HOME`), so what it downloads is in `/work`. It's given the setup proxy (`HTTPS_PROXY`, `https_proxy`, `YARN_HTTPS_PROXY` for Yarn 2 and later, `JAVA_TOOL_OPTIONS` for the JVM's tools, and `NODE_USE_ENV_PROXY=1`, so that Node's own `fetch` and `https` use it), and no URL and no verify environment value. Its output goes to the task's log in CloudWatch, for you; a run's comment shows only a reason. It has 20 minutes: the workflow stops the task 30 minutes after its start, the 10-minute start-up allowance included.
- **carrier** runs the runner image, and starts only once setup has stopped, so its presigned PUT is never in a process while setup's code runs. The PUT is signed before the task starts, and only the carrier is given it. It mounts `/work` read-only. If setup succeeded, it packs `/work/checkout` and `/work/home` (symlinks as links, never followed) and uploads them with its PUT. It counts the packed bytes as it writes them and stops at 4 GiB, uploading nothing. Its exit code says which: 0 uploaded, 10 setup failed, 11 too large, 1 its own failure, which includes a disk that fills before the pack reaches 4 GiB. The task stops when it exits. The run's fetch unpacks it into the run's `/work`, so the app finds the checkout and home where setup left them.

Like the run task, it has no task role, so no container gets AWS credentials, and its own execution role (shared with no other task) only pulls its images, the base images through the same pull-through cache, and writes its logs. 2 vCPU, 4 GiB of memory and 30 GiB of disk; the volumes go with the task. `VerifySetupTaskDefinitionArns` and `VerifySetupSecurityGroupId` in the Workflow stack's outputs name its task definitions and security group.

Its security group reaches only the verify setup proxy, the VPC endpoints and S3 through the gateway endpoint, and nothing can connect to it. The setup proxy (`verify-setup-proxy.lgtmoose.internal`, `VerifySetupProxyUrl` in the Proxy stack's outputs) is the same proxy again, as a third service with its own security group, allowing only these hosts on 443, and `verify.setupHosts`:

| Registry      | Hosts                                        |
| ------------- | -------------------------------------------- |
| npm           | `registry.npmjs.org`, `registry.yarnpkg.com` |
| PyPI          | `pypi.org`, `files.pythonhosted.org`         |
| crates.io     | `index.crates.io`, `static.crates.io`        |
| Go            | `proxy.golang.org`, `sum.golang.org`         |
| Maven Central | `repo.maven.apache.org`, `repo1.maven.org`   |
| RubyGems      | `rubygems.org`, `index.rubygems.org`         |
| Packagist     | `repo.packagist.org`                         |
| NuGet         | `api.nuget.org`                              |

It refuses every other host and logs it, counted as the `VerifySetupEgressBlocked` metric. None of them is added to the run's verify proxy or the review proxy, and neither the runner nor the review sandboxes can reach the setup proxy.

Not covered:

- **OS packages.** No Debian or Alpine mirror is allowed: setup isn't root, the root filesystem is read-only, and only `/work` is carried on. A base image must already have the system packages a repository needs.
- **Packagist's downloads and git-sourced dependencies.** Composer downloads most packages from GitHub, and npm, pip and Cargo git dependencies and Go modules that aren't on the module proxy come from their repositories' hosts, often GitHub. GitHub's hosts are refused in `verify.setupHosts`, as in `verify.hosts`, so these installs fail.
- **Registry egress is a way out.** A malicious dependency can send what setup holds, the checkout, to a registry it can publish to. Setup holds no environment value, URL of the run or AWS credential.

Under docker compose, `docker compose --profile verify up -d` starts the verify egress proxy on its own internal network, `lgtmoose-verify`, with `LGTMOOSE_VERIFY_HOSTS` as its allowlist, and `docker compose --profile verify-build build` builds the runner's image. Neither starts without its profile. Nothing checks `LGTMOOSE_VERIFY_HOSTS` against `verify.hosts`, so keep the two the same yourself; the config's refusal of GitHub's hosts doesn't apply to it.

#### `setup: auto`

Instead of a list, `setup: auto` takes one install command from the file it finds at the root of the pull request's checkout:

| File                | Command                           | Needs in the base image | Registry hosts                       |
| ------------------- | --------------------------------- | ----------------------- | ------------------------------------ |
| `pnpm-lock.yaml`    | `pnpm install --frozen-lockfile`  | `pnpm`                  | `registry.npmjs.org`                 |
| `package-lock.json` | `npm ci`                          | `npm`                   | `registry.npmjs.org`                 |
| `uv.lock`           | `uv sync --locked`                | `uv`, Python            | `pypi.org`, `files.pythonhosted.org` |
| `requirements.txt`  | `pip install -r requirements.txt` | `pip`                   | `pypi.org`, `files.pythonhosted.org` |
| `go.sum`            | `go mod download`                 | `go`                    | `proxy.golang.org`, `sum.golang.org` |

It runs as the same command would in a `setup` list: in the same setup task, with the same limits. The hosts in the table are the ones each command uses by default; the setup proxy allows every command the same list ([Setup tasks](#setup-tasks)).

- **More than one of these files, or none,** blocks the run before its setup task or app starts. Its comment names what was found and gives a `setup` line to write instead.
- **Only names at the root count.** LGTMoose never opens the files. The name must match exactly, letter case included, and be a regular file, not a symlink or a directory.
- **The pull request decides which files are there.** The setting comes from the base branch, but a pull request that adds, removes or renames one of these files changes which of the five commands runs, or blocks its own run. It can't choose any other command, but the command runs what the pull request's own files tell it to, such as install scripts, as a `setup` list's commands do. To always run the same command, write a `setup` list.
- **The command is logged.** The control task's log has it (`verify run setup: auto`), and so does the run's comment when the command fails.
- **Leaving `setup` out** still means no setup, and a list still runs as written. In `verify.apps`, an app's own `setup`, a list or `auto`, replaces the top level's.

**When the tool isn't in the image,** the command fails, the setup task's log says it wasn't found, and the run is blocked with a comment that says what to do. The official Node images have `npm` but no `pnpm`, and the official Python images have `pip` but no `uv`. Use a base image that has the tool, or write the list yourself: `setup: [npx --yes pnpm@10 install --frozen-lockfile]`, with your pnpm version, or `setup: [pip install uv, uv sync --locked]`.

Update LGTMoose before a repository sets `setup: auto`: an older version refuses the `verify:` block, and `@lgtmoose verify` says so instead of starting a run.

Not covered:

- **Folders below the root.** In a monorepo whose lockfiles are in its apps' folders, write a list, such as `setup: [npm ci --prefix apps/web]`. `auto` on an app in `verify.apps` looks at the root too.
- **Other lockfiles,** such as Yarn's and Bun's. They aren't looked for, so they don't count as a second file either.
- **Python versions for uv.** The hosts uv downloads Python from aren't allowed, so the image needs a version the project accepts.

#### Programs on the `PATH`

`setup` and `start` commands get the base image's `PATH` with `/work/home/.local/bin` added at the end, so nothing installed there replaces one of the image's programs. A `PATH` in the run's environment replaces all of that for `start`, exactly as written: include `/work/home/.local/bin` in it if you need it. Each command runs in a shell of its own, so a `PATH` one sets doesn't reach the next.

- **Commands that pip installs.** Setup isn't root, so in the official Python images pip installs commands such as `uvicorn` to `/work/home/.local/bin`: `start: [uvicorn app:app]` works.
- **pnpm.** The official Node 24 images have `npm`, `npx` and `corepack`, but no `pnpm`. Run it as `npx --yes pnpm@10 …`, with the same version in `setup` and `start`, or, with `packageManager` set in `package.json`, as `corepack pnpm …`. To call `pnpm` by name, also from package scripts that `corepack pnpm` runs, make this the first setup command: `mkdir -p "$HOME/.local/bin" && corepack enable --install-directory "$HOME/.local/bin"`.

Not covered:

- **`corepack enable` alone, and `npm install -g`.** Both write beside the image's own programs and fail, because the root filesystem is read-only.
- **Yarn 2 and later through corepack.** Corepack downloads it from `repo.yarnpkg.com`, which you must add to `verify.setupHosts`.
- **Corepack on Node older than 22.21.** It ignores `NODE_USE_ENV_PROXY`, so corepack can't download anything in setup.
- **HTTPS from Node to loopback, in setup.** It goes to the setup proxy, which refuses it, unless the command sets `NO_PROXY=localhost,127.0.0.1`.
- **Other install directories.** Programs in `/work/home/go/bin` or `/work/home/.cargo/bin` need their path.

## Scenarios

The scenarios a run carries out are written by the verification planner, the same model call that writes the [verification plan](configuration.md). On a repository with `verify_plan.enabled: true` and a `verify:` block at the pull request's base, the planner also turns its plan into scenarios for the runner, but only when the deployment has verify runs on and lists the repository in `verify.repos`. Otherwise the planner isn't asked for scenarios, and the plan is as it was before scenarios existed: a repository can add its `verify:` block before the deployment lists it, without paying for scenarios nothing can run. It reads the diff, the conventions, the linked tickets' requirements (where the summary may show ticket text), the existing tests in the checkout and the plan it wrote. It runs in the review sandbox like the plan, never in the runner, and its spend is counted in the ledger as the planner's.

The planner is a model reading the pull request, so its scenarios are untrusted:

- Each scenario is checked on its own against the scenario format: a fixed set of actions, elements found by role, label, text or test id, and paths on the app only. One that fails is dropped, with a note saying why, and never run. The checks run again when the output is read back, and the runner parses every scenario again before it carries one out. Model output is never run as code.
- At most 8 scenarios of at most 20 steps each are kept, each with a short reason.
- They're kept with the head's plan, for the head's verify runs. When the PR's base branch changes its diff, a verify run still carries out the scenarios from before until a review, or `@lgtmoose verify-plan`, makes the head's new plan: the commit it tests is the same.

**Listing a repository applies from the next push.** A head's plan is made once and kept with or without scenarios, and whether `verify.repos` lists the repository isn't checked against it. After you list a repository, a head that already has a plan still has no scenarios, so its verify runs are recorded as `blocked`; after you unlist one, the head keeps its scenarios, but no new verify run is accepted. No command makes a new plan at the same head: `@lgtmoose verify-plan` and `@lgtmoose full review` reuse the stored one, and `verify-plan` makes one only when none is stored, or when the PR's [base branch changed](commands.md#when-the-base-branch-changes) its diff since. Push a commit: its review, or `verify-plan` on it, makes a new plan.

**Scenarios are written per app.** With [`verify.apps`](#several-apps), the planner's prompt lists each app's name and its `paths` globs, and the planner writes scenarios only for the apps whose files the pull request changes, judging that from the globs and the changed files; nothing else matches the files against the globs. Each app's scenarios are checked on their own, with the same rules and caps: at most 8 per app. Scenarios for a name that isn't one of the base branch's apps are dropped. A run takes only its own app's scenarios, and a head with none for that app is recorded as `blocked` (`no_app_scenarios`, naming the app), and nothing starts. A block without `apps` gets the same prompt and the same scenarios as before.

### Signing in

A scenario can sign in to the app with a test account. Store its details in the run's environment as variables whose names start with `VERIFY_LOGIN_` and go on with capital letters, digits or underscores, such as `VERIFY_LOGIN_EMAIL` and `VERIFY_LOGIN_PASSWORD`, each at least 8 characters.

- **The planner gets the names only.** Prepare reads the names from the environment secret's `lgtmoose:login-keys` tag with DescribeSecret, never the secret's value; a secret stored before the tag existed gives the `VERIFY_LOGIN_` names in its `lgtmoose:keys` tag, which holds as many names as fit in 256 characters. The planner is told those names, and only when there are some: then a scenario's `fill` step may name one in `fromEnv` instead of typing a `value`, and the runner types its value. Without them, the planner's prompt and scenarios are as they were before. Under docker compose, where nothing starts the runner yet, the planner is told no names. If `set` stores the values but then fails to tag the secret, it says so: until you run it again, the planner gets the old names, and a scenario that fills from one you removed is blocked (`env_missing`).
- **Each app has its own names.** With [`verify.apps`](#several-apps), prepare reads each app's `environment` the same way, once for each environment however many apps share it, and the planner's prompt lists each app's names beside the app. A read that fails is logged, and only the apps with that environment get no names. Each app's scenarios are checked with that app's names alone: a scenario with a `fromEnv` in an app without names, or with one naming another app's variable, is dropped. A block in which no app has names gets the same prompt as before. Each app's run gets its own environment's values, so the runner's checks below are per app too.
- **Screening drops any other name.** A scenario that fills from a name the planner wasn't given is dropped with a note that doesn't repeat the name. The runner blocks a scenario whose variable is missing or empty (`env_missing`), or has fewer than 8 characters (`env_value_short`).
- **Values are redacted.** The value is one of the environment's values, so the runner redacts it from the result like every other; the step and its messages name only the variable ([Results](#results)).
- **Use a test account with limited rights.** The app under test, and so the pull request's code, can read every value in the environment, these included. Give the account only what the scenarios need, never an administrator's, and change its password if it may have leaked.

Not covered: sign-in that needs a second factor, and an app that shows the value back on the page in a form redaction doesn't catch.

How good the scenarios are isn't checked: a scenario that passes the format can still miss the point of the change.

## Security

- **Off by default.** With verify runs off, no new role, permission, egress host, environment variable or runner resource is deployed, the control task's read of `lgtmoose/verify/*` and the dashboard's writes included. A CDK test checks that the stacks are then the same as before.
- **Only the control task reads secrets' values.** With verify runs on, the control task's role may read and describe `lgtmoose/verify/*` (NIC-1398, NIC-1874), and prepare reads only the run's own environment, by the name its repository and the base branch's block give, with its secret variables under that name. It may also read settings under `/lgtmoose/verify/` in SSM Parameter Store (`ssm:GetParametersByPath`), and call `secretsmanager:ListSecrets` to find secret variables by name, which shows it the names and tags of every secret in the account and region, never a value (NIC-1910). No review task, Lambda role or runner task can read a verify secret's value. Settings are public values, which the dashboard API also reads (below). The conversation Lambda only learns which repositories may ask, the hosts the deployment approves and the base images' names. A CDK test checks that the control task's role is the only one allowed `secretsmanager:GetSecretValue` on a verify secret.
- **The dashboard may write secrets, never read their values; it reads settings, which are public.** With verify runs on (and not on a multi-tenant deployment), the dashboard API's role may create, replace, tag, describe, restore and schedule the deletion of `lgtmoose/verify/*` secrets (NIC-1875): only what `lgtmoose verify env`'s store sends. It may create a secret, and write tags, only with the `lgtmoose:kind` tag `verify-environment`. It's denied `secretsmanager:GetSecretValue` on them outright, whatever else grants it, which also denies reading them in a batch, and denied deleting one without recovery or with a recovery window under 7 days. To list environments it may call `secretsmanager:ListSecrets`, which AWS doesn't let a policy scope to a prefix: the role can see the names, descriptions and tags of every secret in the account and region, never a value. The writes use the default `aws/secretsmanager` key, so the role needs no KMS grant. For [settings](#settings-and-secret-variables) (NIC-1910) it may list, write and delete the SSM parameters under `/lgtmoose/verify/` (`ssm:GetParametersByPath`, `ssm:PutParameter`, `ssm:DeleteParameter`), which are public `String` values. Secret variables are secrets under `lgtmoose/verify/`, created and tagged with the same kind tag in each request, so the grants and denies above cover them unchanged.
- **The app gets no credentials and no URL.** The run task has no task role, so the app's container, like the others, gets no AWS credentials. It's given no presigned URL, and never mounts the volume the input (with the environment's values and the nonce) is downloaded to. To start the runner, the workflow may pass only the runner's execution role, and the control task's roles for prepare and finish. The task reaches neither GitHub nor the database: its security group reaches only its own proxy, the VPC endpoints and S3. It reaches a model API only if you list one in `verify.hosts`. CDK tests check each. In S3 it reaches only its run's three presigned URLs.
- **Setup tasks hold nothing of the run.** A setup task ([Setup tasks](#setup-tasks)) has no task role, no verify environment value and none of the run's URLs: only a GET for the checkout and one for the setup commands, and the carrier's PUT, which only the carrier holds, and it starts once setup has stopped. Its only way out is the setup proxy, which allows the package registries and `verify.setupHosts`. CDK tests check each.
- **The result is the run's own.** Finish takes only a result that carries the nonce prepare recorded for the run; one without it, or with another, is recorded as blocked (`result_unverified`) and touches no finding. Only the executor has the result's PUT and reads the input the nonce is in.
- **The result is untrusted.** The app can't write the result, but it shares the task's network and `/work` with the executor, which drives it, and it could tamper with what the executor reads there, its own output included. It's the code under test, so it can always make its own run pass, fail or look blocked: `verify.blocking` checks the app's behaviour, and isn't a defence against a hostile author. The result is read against the runner's result format, its text goes into findings only as plain, capped lines, and the run's comment shows only counts, scenario IDs and reason codes ([Results](#results)).
- **Who starts a run.** Only the conversation Lambda may start the verify workflow (`states:StartExecution` on that state machine only), and only for a request it accepted. For [a run after a clean review](#a-run-after-a-clean-review), the post step queues a job that names the review run. No webhook, comment or label can make that job, and the Lambda reads the run, its pull request and its commit from the database, not from the job. The workflow may start the control task and the runner task definitions, pass the runner's execution role and the control task's roles, look at and stop tasks in the cluster, and invoke the presign Lambda.
- **Scenarios name variables, never values.** The planner learns only which `VERIFY_LOGIN_*` variables the run's environment has, from the secret's tags (DescribeSecret; the control task's role may describe and read `lgtmoose/verify/*`); nothing on the planner's path reads a value. A scenario names the variable in `fromEnv`, and only the runner types its value. That adds no reach: the app under test can already read every value in its environment, these included, so use test accounts with limited rights ([Signing in](#signing-in)). As defence in depth, screenshots are never uploaded, only the result is, and every screenshot taken after a `fill` masks the field.
- **Branch tips decide.** The `verify:` block, its branches, its environment and its hosts are read from the tip of the base branch, and the default branch's block from its tip. A pull request can't change them for its own run.
- **Forks never run,** nor does anyone without write access.
- **With `verify.allowAfterReview`, code runs that nobody has read.** Only the pull request's author and its latest push are checked: a bot's earlier commits run once a person pushes on top, and a coding agent that uses a person's credentials passes. A clean review isn't a defence. See [A run after a clean review](#a-run-after-a-clean-review).
- **The default branch says which branches may run.** Someone with write access can create a branch, give it a `verify:` block that lists itself, and open a pull request against it. That's refused unless the default branch's block lists the branch too, and changing the default branch is what branch protection and review cover. Protect the default branch with a ruleset that needs a review, and list there only branches that are protected the same way: the setup still comes from the base branch's own block, so whoever can push to a listed branch decides how its runs start.
- **How the no-access rule is checked.** A CDK test writes every setting the synthesized templates deploy as lines, and for each config shape the lines must match a committed snapshot (`infra/cdk/lib/__snapshots__/iam-*.txt`) exactly. That's every property of every resource, a Lambda function's code and a layer's content included, except a short list of harmless ones, each with its reason: tags (no statement may condition on a resource's or principal's tags; one that does fails), a Lambda function's description, memory and timeout, log retention, and an IAM policy's name. Policy statements get a line each: a role's identity and trust statements held by the role, any other policy document's (a KMS key's, a bucket's or queue's, a log group's) held by the resource and property. A state machine's definition gets a line per state. Each resource's condition (with the expression it names), deletion and update policies are pinned, and so is each template's every parameter, mapping, condition and rule. Imports read as the values their stacks export, and each stack's region and account as placeholders. Only asset hashes are masked, and only where CDK writes one: a function's code or a layer's content in the asset bucket, a bucket deployment's source keys from it, a container image in the asset repository, and the migrations resource's hash of the migrations directory. Each reads as the asset it is, its stack and the name the stack's asset manifest gives it (`⟪Asset:Lgtmoose-Api/GatewayFunction/Code⟫`; the migrations directory's hash reads `⟪Asset:Lgtmoose-Data/migrations directory⟫`), so any resource given another's asset shows, two trading theirs included. A hash anywhere else, a policy statement included, stays as written, and a `§`, which marks a masked hash, anywhere in a template fails. The checks for tags and dynamic references read a statement as its line does, with every function of plain text (`Fn::Join`, `Fn::Split`, `Fn::Select`, `Fn::Sub`, `Fn::Base64`) already evaluated, and again with each reference left taken out, so no part can hide a pattern. What stays unevaluated is always a bare reference (`Ref`, `Fn::GetAtt`, `Fn::ImportValue`, a pseudo parameter, or a part of one split), never holding text of its own; anything else, such as a split of text and a reference together, can't be read and fails. So any change to a grant, a role binding, a resource policy, code location or any other setting fails until the snapshot is updated and the diff reviewed, and CI runs the test without updating snapshots. The test also fails, whatever the snapshot says, on: a resource type it doesn't know; a `Transform` or `Fn::Transform` anywhere; an attribute it doesn't know, `Properties` that aren't a plain object, or a condition on an IAM resource; a parameter without a default, whether a `Ref` or an `Fn::Sub` reads it; an asset hash no asset manifest lists; an export it can't read, an import that no stack of the app exports, or, outside IAM, one whose value is or refers to a role or instance profile; a role or instance profile a resource names that isn't one in the templates; outside IAM and in any output, a role ARN written out, however it's built; a statement it can't read, that refers to a parameter, that turns on a resource's or principal's tags by a condition key or a policy variable, or that holds a dynamic reference; and a managed policy other than Lambda's logging and VPC ones. Its limits: what the templates don't hold isn't read, such as the policy of the default `aws/secretsmanager` key that encrypts verify secrets (giving them a key of their own, a `KmsKeyId` when the CLI creates the secret, needs that key defined in the templates), what a parameter's default names in SSM, such as the NAT instance's image, and what a dynamic reference outside a statement resolves to, such as the database password the database secret holds; the content behind an asset hash is code, reviewed as code; and the few unpinned properties are trusted to stay harmless.
- **Under docker compose,** the runner container mounts the whole `secrets/` directory, `secrets/verify/` included, as it does `secrets/person/`. Nothing in it reads verify environments. Whoever can use the Docker socket already holds the host and its secrets. The verify egress proxy mounts nothing and joins only the `lgtmoose-verify` network and the outbound one; no review service joins `lgtmoose-verify`.

See also [Security](security.md).
