# Verify runs

A verify run starts a pull request's own app in an isolated runner, with a named environment, and tests it. Reading a diff can't catch everything: code that reviews well can still break when it runs.

LGTMoose never runs pull request code otherwise. That's a core security property, so verify runs are off by default and need an explicit opt-in at two levels: the deployment and the repository.

> **Status: the runner isn't built yet.** This release adds the opt-in, environment storage and the `@lgtmoose verify` command. An accepted request is recorded as a run that's `blocked` with the reason "runner not deployed", and nothing runs. Later releases add the isolated runner, its egress rules, the scenarios it runs and the results.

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
},
```

Each repository's owner must be in `allowedOrgs`. Hosts are exact hostnames; GitHub's are refused. Then run `pnpm lgtmoose deploy`.

The conversation Lambda gets both lists in one environment variable, `LGTMOOSE_VERIFY_RUNS`, and Lambda allows 4 KB for all of a function's variables. So `repos` holds at most 50 repositories and `hosts` at most 20, and together they take at most 1536 bytes: the names joined by commas, with a semicolon between the two lists, so each name plus one byte, less one when there are hosts. Fifty repositories of 18 characters, such as `acme/web-dashboard`, and twenty hosts of 26 characters, such as `api-01.staging.example.com`, fit: 50 × 19 + 20 × 27 − 1 = 1489 bytes. Fifty of 20 characters and twenty of 25 don't: 50 × 21 + 20 × 26 − 1 = 1569 bytes. The config check names the limit it passes, and synth fails if the Lambda's environment would still pass 4 KB.

Left out, or with `enabled: false`, nothing changes: the stacks, the review path and every command are as before. `@lgtmoose verify` only answers that verify runs aren't turned on, and the help list doesn't show it.

### 2. The repository

On the default branch, and on any other base branch pull requests target, add a `verify:` block to `.lgtmoose.yaml`:

```yaml
verify:
  start:
    - pnpm install --frozen-lockfile
    - pnpm dev
  ready:
    url: http://localhost:3000/health
  timeout_minutes: 10
  environment: staging
  hosts: [api.staging.example.com]
  branches: [main]
  blocking: false
```

| Key               | What it is                                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`           | Commands that build and start the app, in order. Give `start` or `image`, not both.                                                                   |
| `image`           | A container image that starts the app, instead of `start`. Pin it by digest where you can.                                                            |
| `ready`           | How the runner knows the app is up: `{ url: <health URL> }` or `{ port: <number> }`. A URL's host is `localhost`, `127.0.0.1`, `[::1]` or in `hosts`. |
| `timeout_minutes` | How long the app may take to start and pass its ready check. 1 to 60; 10 by default.                                                                  |
| `environment`     | The named environment the run gets. A name, never a value.                                                                                            |
| `hosts`           | Egress hosts the app needs. Each must also be in the deployment's `verify.hosts`. GitHub's hosts are refused.                                         |
| `branches`        | Base branches whose pull requests may start a run.                                                                                                    |
| `blocking`        | `true`: a failed run blocks the merge. `false` by default: results are advice.                                                                        |

The block is read from the **tip of the pull request's base branch**, never from the pull request. A pull request that adds or edits `verify:` on its own branch doesn't turn verify runs on, and doesn't change how its own run works: the run uses the base branch's block, and the reply says so. An invalid block never fails a review; `@lgtmoose verify` names its bad keys (the first five, and how many more), or says the file isn't valid YAML, or isn't a file it can read (a directory, a submodule, a symlink out of the repository, or over 1 MB).

When the base branch isn't the repository's default branch, the **default branch's** block, read at its tip, must list the base branch in `branches` too. The run is still set up by the base branch's block: its `start` or `image`, `ready`, `environment` and `hosts` describe the code on that branch, which can differ from the default branch's. The default branch only decides which branches may run at all. For a pull request against the default branch, both are the same block.

```yaml
# On main, the default branch: pull requests against main and release may run.
verify:
  # ...
  branches: [main, release]
```

The full list of keys is in the [configuration reference](configuration.md).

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

- **Where they're stored.** On AWS, each environment is one Secrets Manager secret, `lgtmoose/verify/<owner>/<repo>/<env>`, in the deployment's region, holding a JSON object of variables. Under docker compose, add `--secrets-dir deploy/compose/secrets/verify`: each environment is a file there, its secret's name with `/` written as `__` (`lgtmoose__verify__acme__web__staging`), mode 0600, in a directory of mode 0700: `set` makes it so, also when the directory was already there.
- **Values are never shown.** The CLI reads them from the file or a prompt without echo, and never prints or logs them. Errors about a `.env` file give the line number and, where it helps, the variable's name; never a value. `list` shows each environment's variable names only: on AWS from the secret's tags, without reading the secret. Under docker compose, a file `list` can't read as an environment is skipped with a warning that names the file, never its contents, and the others still list. It also warns about each temporary file an interrupted `set` left in that directory, by name and without reading it: such a file may hold values, so delete it.
- **Limits.** An environment holds at most 100 variables and 32 KB. A `.env` file with more is refused whole; the prompt refuses a name past the 100th and asks you to press Enter to finish. A variable's name is letters, digits and underscores, not starting with a digit, up to 128 characters; `__proto__`, `constructor` and `prototype` work too.
- **`set` replaces** the whole environment. It refuses a repository that isn't in `verify.repos`, and refuses everything while verify runs are off. `list` and `remove` work for any repository, so environments left from a repository that's no longer listed can still be removed.
- **`remove`** on AWS schedules the secret for deletion after 7 days; `set` before then restores it with the new values. Removing one that's already scheduled leaves the earlier schedule as it is, and says so. Under docker compose it deletes the file at once.

`.env` files take one `NAME=value` per line, with an optional `export`, `#` comments, and double-quoted (with the escapes `\n`, `\r`, `\t`, `\"` and `\\`; any other backslash is kept as it is) or single-quoted values. Multi-line values aren't read.

## Who may start a run

Comment `@lgtmoose verify` on the pull request, with nothing after it: `@lgtmoose verify plan` gets the help text, not a run (`verify-plan` is another command). It's accepted only when all of these hold, checked in this order:

1. The deployment turned verify runs on.
2. The pull request is open.
3. The deployment lists the repository in `verify.repos`.
4. The pull request comes from a branch of the same repository, not a fork.
5. The commenter has write access to the repository. Only the commenter's access is checked, not the pull request author's.
6. The base branch's tip has a valid `verify:` block.
7. That block lists the base branch in `branches`.
8. When the base branch isn't the default branch: the default branch's tip has a valid `verify:` block that lists the base branch in `branches` too.
9. The deployment approves every host the base branch's block lists.

Otherwise the reply says which one didn't hold, and nothing is recorded. In shadow mode, the reply and the reaction are logged instead of posted, as for other commands.

An accepted request is recorded in the `verify_runs` table: the head commit, the base branch and the commit its block was read at, who asked, the environment's name (never its values), what the run is given (start commands or image, the ready check and its timeout, and the hosts), whether it's blocking, and the status. For now that's always `blocked`, with the reason "runner not deployed", and the reply says nothing was run. One comment records one run, even if it's delivered again.

For a base branch that isn't the default branch, the row doesn't keep the default branch's commit whose block listed the base branch. That check only decides whether the run may start; the run is set up entirely from the base branch's block, whose commit the row keeps. Keeping the other commit would need another database migration, so it's left for when the runner replaces these `blocked` rows.

## Security

- **Off by default.** With verify runs off, no new role, permission, egress host or environment variable is deployed.
- **No access from the review path.** No review task, control task or Lambda role can read `lgtmoose/verify/*`. The conversation Lambda only learns which repositories may ask, and the hosts the deployment approves. The runner, and its role that can read one repository's environments, come with a later release.
- **Branch tips decide.** The `verify:` block, its branches, its environment and its hosts are read from the tip of the base branch, and the default branch's block from its tip. A pull request can't change them for its own run.
- **Forks never run,** nor does anyone without write access.
- **The default branch says which branches may run.** Someone with write access can create a branch, give it a `verify:` block that lists itself, and open a pull request against it. That's refused unless the default branch's block lists the branch too, and changing the default branch is what branch protection and review cover. Protect the default branch with a ruleset that needs a review, and list there only branches that are protected the same way: the setup still comes from the base branch's own block, so whoever can push to a listed branch decides how its runs start.
- **How the no-access rule is checked.** A CDK test reads every resource in the synthesized templates and fails on any type it doesn't know, or a template with a `Transform`. It writes the templates' whole IAM surface as lines, with each stack's own region and account as placeholders: every statement of a role's identity and trust policies, held by the role's stack and full logical ID; every statement of a resource policy (a KMS key's, a bucket's or queue's, a log group's, a VPC endpoint's), held by the resource and its property; every role or instance profile a resource runs as or names, as `<resource> <property> -> <target>`; every managed policy and permissions boundary; and, whatever the type, any other value under a key that looks IAM-related (a policy, role, principal, boundary or permission) and any object with a principal, such as a Lambda permission, whole. For each config shape the lines must match a committed snapshot (`infra/cdk/lib/__snapshots__/iam-*.txt`) exactly, so a grant, binding, attachment, boundary or resource policy added, removed or changed fails until the snapshot is updated and the diff reviewed. CI runs the test without updating snapshots. The test also fails on what it can't read: an intrinsic it doesn't recognise in any of those values, a parameter in a statement, or a managed policy other than Lambda's logging and VPC ones. Every role a resource names, `CredentialsArn` and `DomainIAMRoleName` included, must be a role in the templates, and every instance profile one there. Outside IAM resources, a role ARN written out fails, in an output too, however it's built: as text, `Fn::Sub` with or without variables, `Fn::Join`, or `Fn::Select`, with anything it can't evaluate standing in for any part. So does an import that no stack of the app exports, or one whose export is a role or an instance profile, even one in the app. Its limit: verify secrets are encrypted with the default `aws/secretsmanager` key, whose policy AWS manages outside the templates; giving them a key of their own (a `KmsKeyId` when the CLI creates the secret) needs that key defined in the templates, where its policy goes in the snapshot.
- **Under docker compose,** the runner container mounts the whole `secrets/` directory, `secrets/verify/` included, as it does `secrets/person/`. Nothing in it reads verify environments. Whoever can use the Docker socket already holds the host and its secrets.

See also [Security](security.md).
