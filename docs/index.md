# LGTMoose

Deploy LGTMoose, the open-source AI pull request reviewer for GitHub, in your own AWS account with inline comments, learnings, and check runs.

You deploy it to your own AWS account as a GitHub App, and it reviews every pull request: inline comments, a summary, a status label and a check run. Your team steers it with `@lgtmoose` commands and replies, and teaches it with learnings.

> **Status: alpha.** LGTMoose runs in production on AWS for a pilot organisation, and its end-to-end smoke test on a real AWS account has passed. Reviews run in shadow mode by default: they're recorded, not posted, until a deployment sets `shadow: false`. The first tagged release (v0.1.0) is still to come: it's tagged once the open items in the [release checklist](releasing.md#checklist-for-v010) are done. Report a vulnerability as described in [Security](security.md).

## Pages

- [LGTMoose Cloud](cloud.md): getting started with the hosted service, permissions, and switching to or from self-hosting
- [Architecture](architecture.md): the components, how a review runs, harnesses and fallback, security controls
- [Configuration reference](configuration.md): every key in `lgtmoose.config.ts` and `.lgtmoose.yaml`
- [Providers and auth](credentials.md): storing model credentials, Bedrock, Vertex AI, the credential broker
- [Access](access.md): reviewing each person's PRs on their own credentials, and what a PR says when its author has none
- [Vendor terms](providers.md): what each vendor's terms say about plan credentials and bot approvals
- [Rule packs](rule-packs.md): the review criteria, and adding your own
- [Commands](commands.md): `@lgtmoose` commands and replies on findings
- [Learning](learning.md): how learnings are written, approved and used
- [Verify runs](verify.md): opting in to start a pull request's app with a test environment, and who may ask
- [Feedback signals](feedback.md): acceptance per rule category, and declined findings as eval fixtures
- [Ticket coverage](tickets.md): checking each PR against the Linear tickets it names
- [Dashboard](dashboard.md): signing in with GitHub to see open findings and review runs
- [Evals](evals.md): measuring reviews on fixtures, and comparing providers
- [Costs](costs.md): what you pay AWS and your model vendors for
- [Security](security.md): the threat model and how to report a vulnerability
- [The coworker's Slack app](coworker-slack-app.md): creating the coworker's Slack app from its manifest
- [The coworker's custom sources](coworker-custom-sources.md): letting the coworker read any MCP server, with each person signing in to it with their own account
- [Starting a coworker routine from a webhook](coworker-routine-webhooks.md): a signed request that runs a routine now
- [Revoking the coworker's credentials](coworker-revoke.md): the runbook for revoking and replacing every credential the coworker holds
- [Running the coworker with docker compose](coworker-self-hosting.md): running the coworker on one host of your own, with no AWS account
- [Restoring the coworker's database](coworker-restore.md): the runbook for restoring the coworker's database from a daily backup or a point in time
- [What the coworker keeps](coworker-privacy.md): what the coworker reads, what it keeps about each person, and for how long
- [The coworker's threat model](coworker-threat-model.md): each threat to the coworker, the control against it, and the tests that check it
- [Troubleshooting](troubleshooting.md)
- [Upgrading](upgrading.md), and removing it
- [Releasing](releasing.md): changesets, how a release is published, and deploying a release's images
- [Deploying from GitHub Actions](deploy-from-github-actions.md): deploying a release from a private repository that holds only your config, signed in to AWS with OIDC
- [The deployment repository template](deployment-repo.md): a private repository to copy that deploys a pinned release and opens a pull request for each newer one
- [AWS smoke test](smoke-test.md): the end-to-end check on a throwaway account
- [docker compose](compose.md): running it on one host without AWS, and what holding the Docker socket means

## Quickstart

You need Node 24, pnpm 10, Docker, the AWS CLI signed in to the account to deploy to, and a GitHub organization or account to install the App in.

```bash
git clone https://github.com/lgtmoose/lgtmoose && cd lgtmoose && pnpm install
```

```bash
pnpm lgtmoose setup
```

```bash
pnpm lgtmoose auth bedrock
```

```bash
pnpm lgtmoose deploy
```

1. **`setup`** creates the GitHub App through GitHub's manifest flow, stores its keys in AWS Secrets Manager and writes `lgtmoose.config.ts`. It starts you on Amazon Bedrock, which needs no stored key. It ends by printing the App's handle, such as `@lgtmoose-acme`, which is what commands in PR comments use. To make the docs' `@lgtmoose` work too, add `commandAliases: ["lgtmoose"]` (see [Your App's handle](commands.md#your-apps-handle)).
2. **`auth`** stores or checks a model provider's credential: `bedrock`, `claude`, `codex`, `grok-build`, `api-key` or `vertex`. See [Providers and auth](credentials.md).
3. **`deploy`** bootstraps the AWS CDK the first time, deploys every stack, points the App's webhook at the gateway and prints the App's install link.

Install the App on the repositories you want reviewed. Reviews start in shadow mode; when you've checked a few in the artifact bucket's `shadow/` folder, go live:

1. Set `shadow: false` in `lgtmoose.config.ts` and deploy again. Or, as an owner of an allowed org, turn it off without a redeploy with `pnpm lgtmoose settings set shadow false` or on the dashboard's Settings page ([Runtime settings](commands.md#runtime-settings-lgtmoose-settings)).
2. On each PR that's still open from shadow mode, comment `@lgtmoose full review` once.

Findings raised in shadow mode were never posted, so they have no comment anyone could see, reply to or resolve. The first live run on a PR retires those nobody answered: they stop counting towards its decision, and each summary says how many until a full review runs. The dashboard stops counting them too, including on PRs merged during shadow mode. A full review then raises any that are still there, this time posted. Retired findings stay in the database with the status `shadow`, for the shadow period's figures; they count as neither fixed nor declined.

Each command takes `--help`. To try a review on one PR without deploying, run `pnpm lgtmoose review owner/repo#123 --dry-run` with a Claude Code credential in the environment. To review a branch before it has a pull request, see [Reviewing a branch before its pull request](commands.md#reviewing-a-branch-before-its-pull-request-lgtmoose-review---local).

## Docker

`deploy` builds the control and sandbox container images for ARM64, so it needs Docker running: Docker Desktop, or on x86 Linux, Docker with QEMU emulation for arm64 (for example `docker run --privileged --rm tonistiigi/binfmt --install arm64`).

## AWS permissions

`deploy` uses your current AWS credentials (for example `aws sso login` or `AWS_PROFILE`) and the region in `lgtmoose.config.ts`. Administrator access is simplest. A scoped role needs to assume the CDK bootstrap roles and create the bootstrap stack, plus the calls the CLI makes itself:

- `sts:GetCallerIdentity`
- `cloudformation:DescribeStacks` and `ListStackResources` (destroy finds the coworker's databases through its stack's resources, and the Data stack's database the same way when a failed create left it without outputs)
- `cloudformation:DescribeChangeSet` and `DeleteChangeSet` on the coworker's stack, when it holds a [restored database](coworker-restore.md#5-deploy-with-the-snapshot): deploy has the CDK prepare a change set for that stack, reads it and deletes it. The CDK creates the change set through its bootstrap deploy role, which has `CreateChangeSet`
- `secretsmanager:GetSecretValue`, `CreateSecret` and `PutSecretValue` on `lgtmoose/*` (setup writes them)
- `rds:DescribeDBInstances`, `DescribeDBClusters`, `ModifyDBInstance`, `ModifyDBCluster`, `StartDBInstance`, `StartDBCluster`, `StopDBInstance` and `StopDBCluster` (deploy checks the database's deletion protection, and destroy turns it off). Both start a stopped database to change its protection. Deploy stops it again when it started it to turn protection back on; a database destroy started stays running, even if destroy fails and turns protection back on
- For `auth`: `secretsmanager:CreateSecret`, `UpdateSecret`, `TagResource` (also needed to create a tagged secret), `RestoreSecret`, `DeleteSecret` and `DescribeSecret` on `lgtmoose/provider/*`, and `secretsmanager:ListSecrets`, which can't be limited to a resource
- For `auth` with `--mine` (people's own credentials): the same `CreateSecret`, `UpdateSecret`, `TagResource`, `RestoreSecret`, `DeleteSecret` and `DescribeSecret`, on `lgtmoose/person/*`, plus `UntagResource` there (a store that changes the auth method of a secret without one takes the new tag off again if the value doesn't land), plus `UpdateSecretVersionStage` there for the `AWSPREVIOUS` stage only (a condition `secretsmanager:VersionStage` = `AWSPREVIOUS`; a removal takes that stage off the token's version), plus `ListSecretVersionIds` there for the dates (without it, everything works, but `auth list` may leave out when an account was stored)
- For `auth bedrock`: `bedrock:ListFoundationModels`, `bedrock:GetFoundationModelAvailability` and `bedrock:ListInferenceProfiles`. Model aliases such as `sonnet` are only hinted at: Claude Code picks the model at runtime, so pin model ids in `models` to have them checked
- For deploy's [model checks](credentials.md#model-checks) on a Bedrock provider: `bedrock:GetInferenceProfile`, `bedrock:GetFoundationModel` and `bedrock:GetFoundationModelAvailability`. Without them, deploy warns that the models couldn't be checked and goes ahead
- For deploy's [coworker quota check](credentials.md#the-coworkers-bedrock-quotas), when the coworker runs on Bedrock: `servicequotas:ListServiceQuotas` and `servicequotas:ListAWSDefaultServiceQuotas`. Without them, deploy warns that the quotas couldn't be checked and goes ahead

`auth` stores each provider's credential as `lgtmoose/provider/<id>`.

## Bedrock with AWS credits (the default)

If your AWS account has credits, run the models on Amazon Bedrock in the same account. There's no API key to store or rotate: sandbox tasks call Bedrock with their IAM task role, and the bill goes to the account.

1. In the Bedrock console for your region, request access to the Anthropic models you want.
2. Use a Bedrock provider in `lgtmoose.config.ts`, and pin each tier to a model id or inference profile:

   ```ts
   providers: [
     {
       id: "bedrock",
       harness: "claude-code", // or "agent-sdk"
       auth: "bedrock",
       models: {
         fast: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
         standard: "us.anthropic.claude-sonnet-4-6",
         deep: "us.anthropic.claude-opus-4-8",
       },
     },
   ],
   ```

3. Run `pnpm lgtmoose auth bedrock`. It checks each tier can be called in the region and lists the ids you can pin.
4. Run `pnpm lgtmoose deploy`.

Pinning matters for two reasons. Without pins, Claude Code picks the newest model of each family at runtime, so the task role may call any Anthropic model and profile. With all three tiers pinned, the task role may call only those models and their inference profiles. See [Providers and auth](credentials.md#bedrock-with-aws-credits) for the details, Vertex AI and the `agent-sdk` harness.

## One install per account

One AWS account and region holds one install for now, because the secret and stack names are fixed. Put a second install, such as staging, in another account or region.
