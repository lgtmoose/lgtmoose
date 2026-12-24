# Troubleshooting

Diagnose and resolve common LGTMoose deployment, Docker ARM64 build, AWS permission, shadow mode, and pull request review gating issues quickly.

## Deploying

**`deploy` fails building images.** It builds ARM64 images, so Docker must be running: Docker Desktop, or on x86 Linux, Docker with QEMU emulation for arm64 (for example `docker run --privileged --rm tonistiigi/binfmt --install arm64`).

**`deploy` is refused by AWS.** It uses your current AWS credentials (`aws sso login`, `AWS_PROFILE`) and the region in `lgtmoose.config.ts`. [Getting started](index.md#aws-permissions) lists the permissions a scoped role needs.

**`deploy` says the config is invalid.** The message names the key, such as `providers[0].auth`. The [configuration reference](configuration.md) has every key, its type and its default.

**A second install in the same account overwrites the first.** One account and region holds one install, because the secret and stack names are fixed. Use another account or region for staging.

## No review on a PR

Check these in order:

1. **Shadow mode.** `shadow: true`, the default, records reviews to `shadow/` in the artifact bucket and the log instead of posting them. Set `shadow: false` and deploy again to post, or set it with `lgtmoose settings` ([Runtime settings](commands.md#runtime-settings-lgtmoose-settings)); `lgtmoose settings get shadow` says which applies. Findings from shadow mode are retired on each PR's first live run; comment `@lgtmoose full review` to raise those still there (see [Quickstart](index.md#quickstart)).
2. **The PR is one LGTMoose ignores.** The gateway drops events on drafts other than comments ([Drafts](commands.md#drafts)), PRs opened by bots that [`autoReviewBots`](commands.md#reviewing-bots-prs-automatically) doesn't list, PRs labelled `skip-lgtmoose`, and repositories whose owner isn't in `allowedOrgs`.
3. **The PR is paused.** Someone ran `@lgtmoose pause`. `@lgtmoose resume` (write access) starts automatic reviews again; `@lgtmoose review` runs one anyway.
4. **The webhook didn't arrive.** In the GitHub App's settings, under Advanced, check recent deliveries. `deploy` points the webhook at the gateway; run it again if the URL is wrong. The reconciler queues reviews that a missed webhook lost, for PRs updated within `reconcileLookbackHours` (24 by default).
5. **The repo config is invalid.** An invalid `.lgtmoose.yaml` on the base branch fails every review of a PR into it. The `LGTMoose` check names the bad keys. Fix the file on the base branch: LGTMoose can't review the PR that fixes it, so a person has to merge that one. Then merge the base branch into each open PR's branch, or rebase it: until then, the PR can still be read at its old base. An invalid `verify` or `decline` block isn't the cause: it's ignored, and only a PR that changes the file gets a finding about it. See the [configuration reference](configuration.md#lgtmooseyaml-per-repository).
6. **A job failed.** Jobs that fail for good go to a dead-letter queue, which raises the `DeadLetterAlarm` in `Lgtmoose-Api` (webhook jobs) or the `ConversationDeadLetterAlarm` in `Lgtmoose-Workflow` (comments). The Step Functions console shows each review's execution and the step that failed.

## A review that doesn't approve

The summary comment says why. A COMMENT review held for a reason other than its findings also says it in its own body, in one sentence starting "Approval is held:", since the summary is edited by the next run. Common reasons:

- **The review is incomplete.** A batch had no valid output after every provider in `providers` was tried, so the review can't approve. The summary says so, and the check asks a person to look.
- **A prompt-injection attempt was flagged.** Text aimed at an AI reviewer on a line the PR adds is a blocking `prompt_injection` finding; in the title, description or an outsider's comment it holds approval for the run. If it's a false positive in a file that's meant to contain such text (tests for a prompt detector, docs about prompt injection), list it under `injection.allow` in `.lgtmoose.yaml` on the base branch. Someone other than the PR's author with write access can also resolve the finding.
- **Dependency changes in lockfiles need a person to check them.** The summary's "Dependency changes to check" says which, such as a package that resolves from a host LGTMoose doesn't know. If you trust that source, add it to `registries` in `.lgtmoose.yaml` on the base branch: a host (`npm.example.com`), or one GitHub owner or repository (`github.com/acme`, `github.com/acme/tool`), which covers its release and archive downloads. A git dependency (`git+https://…`) or a `/tarball/` address may still be noted: those need the whole host the note names, such as `github.com` or `codeload.github.com`. Then merge the base branch into the pull request, which also starts a review. A note about an address that may hide its host can't be cleared this way: fix the line the note names. Declining a finding, approving the pull request or adding a learning doesn't clear this hold. Trusting a repository trusts everything GitHub serves under its address, which includes commits from forks' pull requests.
- **A credential was committed.** A line the PR adds holds something in a well-known credential format, so it has a blocking `secrets` finding. If it's real, revoke or rotate it: removing the line leaves it in git history. If it's made up (a test fixture, a doc), someone other than the PR's author with write access has to resolve or decline the finding. To stop new ones in that file, then list it under `secrets.allow` in `.lgtmoose.yaml` on the base branch; that doesn't close one already posted. A finding in a file the review skips, such as a lockfile, also needs that person to close it after the fix. See [Security](security.md#committed-credentials).
- **A blocking finding is still open.** Resolving its thread only counts when someone other than the PR's author, with write access, resolves it. When the author resolves it, LGTMoose takes it as fixed and rechecks it on the next review, or when you comment `@lgtmoose review` (not when it was resolved on a draft or a pull request labelled `skip-lgtmoose`, or by a bot); the finding's **Still open because** reason says what that recheck found. A reply saying it's fixed counts only when the code check agrees and the reviewer doesn't raise it again. See [Commands](commands.md).
- **Another reviewer's comment is still open.** An unresolved inline comment marked Critical, Major or a bug, from another bot or someone with a say in the repository, counts as an open finding. The summary lists it with who raised it. Resolving its thread starts nothing by itself: comment `@lgtmoose review` afterwards, and LGTMoose decides again, normally without a model call. Push or comment `@lgtmoose full review` instead if the commit was reviewed in shadow mode or before you upgraded to a version that does this. If the pull request's base branch changed since its review, `@lgtmoose review` on the same commit doesn't read what the new base adds to the diff: push, or comment `@lgtmoose full review`. If it was already reviewed on the new base before you upgraded to a version that reads those files on a push, it needs the full review.
- **The repository leaves it to a person.** With `gate.human_approval` in `.lgtmoose.yaml`, a pull request that changes a listed path, or more than so many lines, is never approved by LGTMoose. The summary says what matched. Another review won't change it: a person approves. See [A person's approval by path or size](commands.md#a-persons-approval-by-path-or-size).
- **The PR is a draft.** LGTMoose decides again when it's marked ready. See [Drafts](commands.md#drafts).
- **`gate.approve: false`** in `.lgtmoose.yaml` posts COMMENT instead of APPROVE on a clean review.

LGTMoose's approval may not count towards GitHub's required reviews: see [Providers](providers.md#github-do-app-approvals-count-towards-required-reviews). Make the `LGTMoose` check run a required status check instead.

## Reviews approve with no findings on a first-party model

If reviews on a Claude token or API key approve almost every time, finish in a few seconds and their transcripts show no tool calls, the model is thinking too little. LGTMoose passes Claude Code `--effort high` for reviews; an older LGTMoose passed none, and the CLI's own default can be lower on newer models. Upgrade, or raise `providers[].effort.standard` to `xhigh` (see the [configuration reference](configuration.md)), or, without a redeploy, `pnpm lgtmoose settings set providers.<id>.effort.standard '"xhigh"'` ([Runtime settings](commands.md#runtime-settings-lgtmoose-settings)). Claude Code skips effort on a model without it, such as Haiku 4.5.

## Model credentials

**`pnpm lgtmoose auth list`** shows which providers have a stored credential, and which lack one.

**A credential alarm fired.** Each stored credential has a `CredentialAlarm-<provider id>` alarm on the `CredentialProblem` metric. It fires when the secret is missing, being deleted or has no current version, when a Claude token is close to its year's expiry, or when a run was refused for auth (an expired or revoked token) or a ChatGPT sign-in's refreshed tokens were dropped. The 6-hourly check clears those last two at its next run even if nothing changed, so an alarm that cleared on its own may still need you to sign in again. Run `pnpm lgtmoose auth <method>` again for that provider. The credential broker's log says which run hit it.

**A model alarm fired, or deploy warned about a model.** `Lgtmoose-Workflow-ModelAlarm-<provider id>` fires when a model a provider is pinned to can't be called: the inference profile doesn't exist in the region, a bare model ID needs a profile, model access isn't granted, or the model's agreement isn't accepted. The health check's `model unavailable` log line, and the deploy warning, name the tier, model ID, region and fix. `pnpm lgtmoose auth bedrock` lists the profiles and models the region offers. To see its state: `aws cloudwatch describe-alarms --alarm-name-prefix Lgtmoose-Workflow-ModelAlarm`. See [Model checks](credentials.md#model-checks).

**Reviews slow down or move to another provider.** A rate limit, a used-up plan or a rejected credential sends a batch to the next provider in `providers`, and the provider sits out for a while (the `provider_cooldowns` table). The summary comment's usage line, near its end, lists each provider's usage, including limit hits and fallbacks.

**Every Grok Build attempt fails with "Sandbox mode is enabled but not available on this system".** The Grok Build CLI (`agent`) has a sandbox of its own, which needs Linux 6.2 or later. Fargate runs an older kernel, so with the sandbox on, the CLI exits before it starts. The attempt fails with no fallback, and the batch isn't reviewed. LGTMoose before this fix started the CLI with `--sandbox enabled`. It now passes `--sandbox disabled` (the CLI's allowlist mode); upgrade and deploy again. The CLI's sandbox only confines shell commands, and a review run denies every shell command, so turning it off doesn't widen what the model can do. What confines the run is LGTMoose's own:

- **Permissions:** read-only ask mode, with no writes, shell, web fetches or MCP tools. Reads are denied under system directories such as `/proc`, `/etc` and `/home`, and in the CLI's home. The run also sets the CLI's read boundary to its copy of the checkout (`sandbox.readBoundary: "workspace"`), which refuses reads of most paths outside it, such as LGTMoose's own files or the rest of `/tmp`, with the CLI's sandbox off too. The CLI still lets a few system paths through, and the denies cover all but `/lib64`, `/nix/store` and `/nix/var/nix/profiles`. The pinned CLI applies the boundary only while the vendor's read-control feature flag is on for the account, and doesn't report whether it is; where it's off, only the denies confine reads. A directory listing isn't checked against either, so names of files outside the copy can still be listed, but not their contents. If the CLI rejects a value in the run's `cli-config.json`, it renames the file to `cli-config.json.bad` and runs on its defaults, without these rules; the attempt then fails as a process error instead of reviewing.
- **The checkout copy:** it leaves out `.git`, `.cursor`, `.claude`, instruction files and symlinks.
- **Environment:** a temporary home, and only `PATH`, the proxy settings and the key from the task's environment.
- **Container:** a read-only root filesystem, a non-root user, and capabilities dropped.
- **Network:** the security group reaches only the egress proxy, the VPC endpoints and S3's gateway endpoint. The proxy allows only the providers' model API hosts and `extraEgressHosts`.

**Every Grok Build attempt fails with "agent --version reported …, not …".** The second value in the message is the pinned `GROK_BUILD_VERSION`, set in `packages/harness/src/version.ts`. The `agent` the run found isn't that Grok Build CLI build. The unified `grok` CLI also installs an `agent`, which doesn't read the run's `cli-config.json` and would run without its deny rules, so the harness refuses to start it, before the model runs. The attempt fails as a process error with no fallback. The sandbox image installs the pinned build. For evals or a local run, install that build from `https://downloads.cursor.com/lab/<version>/linux/<x64|arm64>/agent-cli-package.tar.gz`, checking it against `GROK_BUILD_SHA256`, and put its `cursor-agent` first on `PATH` as `agent`, or set `binaryPath`. A version check that fails or times out fails the same way.

**Codex attempts fail with "Codex couldn't start its command sandbox".** The message ends with `bwrap`'s own error, such as "No permissions to create a new namespace". Codex runs every command in a `bwrap` sandbox that needs a user namespace, and Fargate, like some other hosts, refuses those. Codex then can't read any file, so the batch fails as `shallow` and moves to the next provider in `providers`; with none left, the review is incomplete. Trying again on the same host doesn't help: put another provider in `providers`, and point `roles.reviewer` at it so batches don't pay for a Codex attempt first. See [Providers](providers.md#openai-codex).

**A provider only runs a few tasks at once.** Each credential has a concurrency limit across every review: 1 for a ChatGPT sign-in, 2 by default for other plan credentials, 16 for API keys. Batches wait for a free slot. See [Providers and auth](credentials.md#the-credential-broker).

**The sandbox can't reach a host.** Sandbox tasks reach only their providers' model APIs and `extraEgressHosts`, through the egress proxy. A refused request counts in the `EgressBlocked` metric, and the proxy's log names the host. Add a regional endpoint or gateway to `extraEgressHosts` if you need one; GitHub's hosts are always refused. On AWS, requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket; the config doesn't reject such a host.

## Replies on LGTMoose's threads

**The unlinked thread alarm fired.** `UnlinkedFindingThreadAlarm` in `Lgtmoose-Workflow` fires when someone replies on a review thread LGTMoose started and no finding is linked to that thread, even after LGTMoose tries to link findings saved without their comment's ID. Such replies can't be acted on, so a break in how findings record their comments shows up here. The conversation Lambda's `reply on our thread with no finding linked` warning names the repo, PR, comment and thread. Some causes are harmless and need nothing done:

- a finding that was deleted;
- a finding saved without its comment's ID before that was fixed, and closed since: only open or outdated findings are linked again, so replies on old closed threads keep counting;
- a place two findings share, which LGTMoose leaves unlinked on purpose rather than guess.

Look for a break in linking only when replies on threads of new, still-open findings are counted. The answer LGTMoose posts names the dashboard and `lgtmoose findings`; on a deployment with `dashboard: false` neither is there, so that answer gives no way to decline the finding.

## Trying a review locally

`pnpm lgtmoose review owner/repo#123 --dry-run` reviews one PR on your machine and prints what LGTMoose would post, without posting anything. It needs a GitHub token (`GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`) and a Claude Code credential in the environment. Behind an HTTPS proxy, set `NODE_USE_ENV_PROXY=1`. With no pull request yet, [`--local`](commands.md#reviewing-a-branch-before-its-pull-request-lgtmoose-review---local) reviews the current branch.

## Logs

Each part logs to its own CloudWatch log group: the gateway (`Lgtmoose-Api`), the egress proxy (`Lgtmoose-Proxy`), and the dispatcher, conversation Lambda, reconciler, credential broker, presigner and review tasks (`Lgtmoose-Workflow`). Most are kept for a month; the credential broker's audit log is kept longer (3 months on `lean`, a year on `standard`). No credential is ever logged.
