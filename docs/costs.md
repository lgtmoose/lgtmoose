# Costs

Understand AWS infrastructure and model token costs when self-hosting LGTMoose in your own account, plus profile estimates and tuning options.

LGTMoose runs in your AWS account, so you pay AWS for what it deploys, and your model vendors for what the reviews use. There's no LGTMoose service to pay for. This page lists what costs money, an estimate for each profile, and what you can change.

## Always on

These run whether or not anyone opens a PR. `profile` in `lgtmoose.config.ts` picks the size:

| Part                                                                 | `lean` (default)                                     | `standard`                                                           |
| -------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| Database                                                             | RDS PostgreSQL on `db.t4g.micro`, one AZ, 20 GiB gp3 | RDS PostgreSQL on `db.t4g.small` with a Multi-AZ standby, 20 GiB gp3 |
| NAT for the app subnets                                              | one `t4g.micro` NAT instance                         | a NAT gateway in each of two AZs                                     |
| Egress proxy (Fargate, ARM64, 0.25 vCPU, 512 MiB)                    | one task                                             | two tasks                                                            |
| Interface VPC endpoints (ECR API, ECR Docker, Secrets Manager, Logs) | 4, in one AZ                                         | 4 in each of two AZs: 8                                              |
| Log retention                                                        | a week (the credential audit log: 3 months)          | a month (the credential audit log: a year)                           |
| Alarms                                                               | dead letters, credentials, reconciler, rise in spend | those, plus database CPU, free storage and failed reviews            |

Also always there, but small: Secrets Manager secrets (one for the GitHub App, one for the webhook secret, the database's, and one per stored provider credential), the S3 artifact bucket, and CloudWatch logs.

Both profiles span two AZs, because an RDS subnet group needs two; `lean` puts its NAT, sandbox subnet and endpoints in one of them. `lean` is meant for one team. `standard` is for when the database, NAT and proxy shouldn't depend on one AZ.

## Monthly estimate

**An estimate, not a quote.** It uses AWS's on-demand list prices for **us-east-1**, read from the AWS Price List API in November 2026 (offers published 4 to 13 November 2026), for 730 hours a month, with no free tier and no savings plans. Prices differ by region and change over time: put the figures into the [AWS Pricing Calculator](https://calculator.aws/) for your region before relying on them.

| Line                                                       | `lean`                                     | `standard`                                |
| ---------------------------------------------------------- | ------------------------------------------ | ----------------------------------------- |
| NAT                                                        | t4g.micro at $0.0084/h: $6.13              | 2 NAT gateways at $0.045/h: $65.70        |
| NAT public IPv4 ($0.005/h each)                            | 1: $3.65                                   | 2: $7.30                                  |
| NAT instance disk (8 GiB gp3 at $0.08/GB-mo)               | $0.64                                      | none                                      |
| Interface endpoints ($0.01/h each per AZ)                  | 4: $29.20                                  | 8: $58.40                                 |
| Database instance                                          | db.t4g.micro single-AZ at $0.016/h: $11.68 | db.t4g.small Multi-AZ at $0.065/h: $47.45 |
| Database storage (20 GiB gp3)                              | $0.115/GB-mo: $2.30                        | Multi-AZ, $0.23/GB-mo: $4.60              |
| Egress proxy (Fargate ARM: $0.03238/vCPU-h, $0.00356/GB-h) | 1 task: $7.21                              | 2 tasks: $14.42                           |
| Secrets Manager ($0.40 each; 4 with one stored provider)   | $1.60                                      | $1.60                                     |
| CloudWatch alarms ($0.10 each, one stored provider)        | 6: $0.60                                   | 9: $0.90                                  |
| **Fixed total**                                            | **about $63 a month**                      | **about $200 a month**                    |

On top of the fixed total, and growing with use:

- **Data through NAT and endpoints**: $0.045/GB through a NAT gateway (not a NAT instance), $0.01/GB through an interface endpoint. Pulling the sandbox image (several hundred MB) through the ECR endpoints is most of it.
- **CloudWatch logs**: $0.50/GB ingested, $0.03/GB-month stored. A few GB a month is a few dollars.
- **API Gateway, Lambda, SQS, Step Functions and S3**: cents a month at a team's PR volume, and mostly inside the free tier where it applies.
- **Each review** (below).

The interface endpoints are the largest line in `lean`. They are what keeps sandbox tasks off the internet, so they aren't optional.

## Per review

Each review is one Step Functions execution:

- **Control tasks** (Fargate, ARM64, 1 vCPU, 2 GiB, 50 GiB disk): one to prepare the run and one to post it.
- **Sandbox tasks** (Fargate, ARM64, 2 vCPU, 4 GiB, 30 GiB disk): one per batch, plus one per judged reply, and on a full review one for the walkthrough. `maxConcurrency` (4 by default) caps how many run at once for one PR.
- **Lambdas**: the gateway, the dispatcher, the presigner and the credential broker, each a short call per step.
- **Model usage**: the reviewer's tokens for each batch, a fast-tier call for each judged reply, and on a full review a fast-tier call for the walkthrough. This is usually the largest part of a review's cost.

At the list prices above, a control task costs about $0.04 an hour and a sandbox task about $0.08 an hour. For example, a review of four batches that each take 8 minutes, with 5 minutes of control tasks, is about $0.05 of AWS compute. That's an illustration, not a measurement: batch times depend on the PR and the model. The model usage is billed separately (below).

Scheduled work runs on its own: the reconciler (every `reconcileIntervalMinutes`, 30 by default, no model calls) and the credential health check (every 6 hours, no model calls).

## Model usage

Who pays for model usage depends on the provider's `auth`:

| Paid by                | `auth`                                                                                              | What it means                                                                                                                                                                                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Person's plan          | `oauth-token` (a Claude plan), `chatgpt-login`, a Codex `access-token`, a Grok Build user `api-key` | Counts against that plan's limits, and any usage the plan itself bills, such as extra usage a plan has turned on, or a Grok Build user key's usage. Nothing is charged per token to the deployment's own accounts. Read [what each vendor's terms say](providers.md) first. |
| Billed by the vendor   | `api-key` (but Grok Build's), Grok Build `service-account`                                          | Billed to the vendor account the key belongs to.                                                                                                                                                                                                                            |
| Billed to AWS          | `bedrock`                                                                                           | Billed to the AWS account, so AWS credits pay for it.                                                                                                                                                                                                                       |
| Billed to Google Cloud | `vertex`                                                                                            | Billed to the Google Cloud project.                                                                                                                                                                                                                                         |

Every attempt is recorded in the `provider_usage` table (tokens, estimated cost, limit hits and fallbacks).

The `tenant_data` export (`POST /api/exports`) has one `providerUsage` entry per attempt. Its `inputTokens` leaves out cached input, which is in `cacheReadTokens` and `cacheWriteTokens`. A count the harness didn't report is `null`. So are `modelCalls` (the requests the model answered in the attempt), `firstRequestTokens` and `largestContextTokens` (the input of its first and largest request, cached tokens included) when the harness doesn't report each request: only Claude Code and the Agent SDK do. Claude Code doesn't list the request it makes to compact its own context when that fills up, so these three leave it out. The Usage page's input tokens are the three added together, with `null` as 0; the page adds up only shared providers' attempts from the last 30 days, in your repositories, while the export has every attempt.

**Every dollar figure LGTMoose shows is an estimate**: the tokens times the price for their model tier (`budgets.prices`, or else a Claude list price), for every harness, Codex and Grok Build included ([How the cost is estimated](#how-the-cost-is-estimated)). The exception is a review run's cost, on the dashboard's Runs page, in `lgtmoose runs` and in the `tenant_data` export's review runs. It's what the CLI itself reported for the run's review batches, so it can differ from the Usage page and the summary. It leaves out the run's other batches, such as the verifier's, and is missing when the CLI reported no cost, as Codex and Grok Build don't. No figure is a bill. For a person's plan, a figure is what the same tokens would cost at those prices, not what the plan charges. LGTMoose doesn't read your AWS, Google Cloud or vendor bill. These places say who pays:

- the dashboard's Usage page has a "Paid by" column for each shared provider, from the provider's current `auth` in the deploy config. It labels the whole 30-day row, so a provider whose `auth` changed within that window shows its new payer for all of it. A provider the config no longer has shows "Unknown";
- the Contributors page says who pays for each person's own credential, by the auth method they stored. A person's own credential is never on the Usage page;
- each review's summary comment has a usage line near its end, collapsed under **Run details**: for each provider the run used, its tokens in and out, its estimated cost and who pays. The input figure counts cache reads and writes, as the cost estimate and the dashboard's Usage page do, and says how many of them were cached, for example `1.2M in (1.1M cached), 2.6k out`. A shared provider's payer comes from its current `auth` in the deploy config; one the config no longer has shows "payer unknown". The PR author's own credentials are one entry, "author's credential", with their tokens and estimated cost but no provider or payer: the summary can be public, and the payer would say what the author stored. A batch that ran but reported no usage counts as $0.00 on the line, while the spend ledger charges it a default estimate. The line is left out when the run recorded no attempts. A line above it counts the run's batches by what they did, with the attempts that fell back or failed, for example `review 2 (1 abandoned attempt) · walkthrough 1`. Later reviews don't read Run details.

### Bedrock spend in Cost Explorer

The deploy creates one Bedrock application inference profile for each tier of a Bedrock provider that is pinned to a model ID or a system inference profile, such as `us.anthropic.claude-sonnet-4-6`, without a `[1m]`-style modifier. The profile copies that model, and the sandbox calls the profile's ARN instead of the model ID. Each profile has two tags:

- `lgtmoose:deployment`: the Workflow stack's name, `Lgtmoose-Workflow`. It's the same in every deployment, so it marks LGTMoose's Bedrock spend rather than telling deployments apart;
- `lgtmoose:tier`: `fast`, `standard` or `deep`.

Every call on a tier's deploy-config model goes through its profile: reviews, the verifier, the reply judge and Claude Code's background calls, which use the fast tier's model. The exception: when any tier is an alias with a modifier, such as `sonnet[1m]`, Claude Code's background calls are untagged (see below).

To see the spend, do this once per AWS account: open Billing and Cost Management, then **Cost allocation tags**, select `lgtmoose:deployment` and `lgtmoose:tier`, and choose **Activate**. In an AWS Organization, the management account does this. A tag is listed only after a resource with it exists, which can take up to a day after the deploy. Tags apply only from activation on: spend before then stays untagged.

In Cost Explorer, filter on the tag `lgtmoose:deployment` and group by the tag `lgtmoose:tier`. Filter on the tag, not on the service: Anthropic's models can be billed under their own service names. To tell deployments apart, which each have their own account or Region, also group or filter by **Linked account** or **Region**.

Not tagged:

- a tier on an alias such as `sonnet`, or on `default`: Claude Code picks the model at runtime, so there's nothing to copy at deploy. Pin the tier to tag it. One exception: Claude Code resolves an alias through the variable a pinned tier of the same family sets (`haiku` from fast, `sonnet` from standard, `opus` from deep), so its spend is billed under that tier's profile and tag. For example, `standard: "opus"` with `deep` pinned to an Opus model is tagged `lgtmoose:tier=deep`. This doesn't apply when any tier is an alias with a modifier (next item);
- a tier with a `[1m]`-style modifier, such as `us.anthropic.claude-sonnet-4-6[1m]`: it calls the model ID as before, because it isn't confirmed that Claude Code takes the modifier on a profile ARN. When any tier is an alias with a modifier, such as `sonnet[1m]`, aliases resolve to the pinned model IDs rather than to the profiles, for the same reason. Then every alias tier and Claude Code's background calls are untagged, even with the fast tier pinned. The pinned tiers' own calls are still tagged;
- a tier already set to an ARN;
- a runtime model override: a model other than the deploy config's model for its tier is called as given, so its spend is untagged;
- learnings embeddings (`learnings.embeddings: "bedrock"`), which the control task calls directly.

Pinning another model replaces the tier's profile on the next deploy. The new profile has the same tags.

## Spend caps

To stop reviews that are running now, see [Stop reviews now](#stop-reviews-now).

`budgets` in the deploy config sets hard limits on model spend. Every model cap is optional: with none set, nothing is capped, but each run's estimated cost is still recorded. Verify runs' runner compute has a budget of its own ([Runner compute](verify.md#runner-compute)).

```ts
// lgtmoose.config.ts
budgets: {
  perPullRequest: { runsPerDay: 20, costPerDayUsd: 15 },
  perRepoMonthlyUsd: 500,
  monthlyUsd: 2000,
},
```

| Cap                            | Applies to                              | Resets                    | Lifted by                                                         |
| ------------------------------ | --------------------------------------- | ------------------------- | ----------------------------------------------------------------- |
| `perPullRequest.runsPerDay`    | runs that call a model, per PR          | 00:00 UTC                 | a review command from someone with write access, for that one run |
| `perPullRequest.costPerDayUsd` | estimated cost per PR                   | 00:00 UTC                 | the same                                                          |
| `perRepoMonthlyUsd`            | estimated cost per repository           | the 1st of the month, UTC | only a change to the deploy config or its runtime setting         |
| `monthlyUsd`                   | estimated cost for the whole deployment | the 1st of the month, UTC | only a change to the deploy config or its runtime setting         |

Set a cost cap well above what one review costs. A batch starts only when its estimate fits under every cap ([What happens at a cap](#what-happens-at-a-cap)), so a cap below one review batch's estimate stops reviews entirely. That estimate is $0.60 at Sonnet's default prices ($1.00 at Opus's) until the deployment has history, and its own average after that. At $0.60, a cap of $15 a day fits about 25 review batches a day on one PR, and at an average of $1.20, 12.

An owner of an allowed org can change any of `budgets` without a redeploy, with [`lgtmoose settings`](commands.md#runtime-settings-lgtmoose-settings). The deploy config stays the default, and a value set with `lgtmoose settings` overrides it until it's unset. The next task uses the change. A `monthlyUsd` set only that way has [no alarms of its own](#alerts).

A [bootstrap from review history](learning.md#starting-with-your-history) counts against the monthly caps, the repository's and the deployment's, and a tenant's own budgets and cap per repository, like a review run. It belongs to no PR, so the per-PR caps don't apply to it. It also has its own cap, `learnings.bootstrapMaxCostUsd` (5 USD by default).

A repository can set lower caps for itself in `.lgtmoose.yaml`, never higher ones. The file is read at the PR's base, like the rest of it, so a PR can't change its own caps:

```yaml
# .lgtmoose.yaml
budgets:
  per_pull_request:
    runs_per_day: 5
    cost_per_day_usd: 10
  monthly_usd: 200
```

On a deployment with tenants, an organization's owner can also set a monthly cap per repository in the dashboard's settings. The lowest of it, the deployment's and the repository's own applies, and it stops a run as they do.

There, the deploy config's `monthlyUsd` counts what the deployment paid for all the tenants together, and once it's reached it stops every tenant's runs. Only a change to the deploy config raises it. An organization's own daily and monthly budgets count only its own spend, and so does a `budgets.monthlyUsd` its owner sets as a runtime setting: the lowest of that and its monthly budget applies, and neither gets past the deployment's cap. Its other `budgets` settings apply to its own runs only. It can't set `budgets.prices`: every tenant's spend is counted at the deploy config's prices or, for a tier with none, at the default price for the model the organization sets ([below](#how-the-cost-is-estimated)). A cheaper model than the tier's is counted at the tier's default. To count a tier at one price whatever model an organization picks, set `budgets.prices.<tier>` in the deploy config. What runs on an organization's own model key or AWS role isn't paid for by the deployment, so `monthlyUsd` leaves it out; the organization's own budgets, and the caps per repository and per PR, still count it. Until a run settles it counts toward `monthlyUsd` in full, whichever key it uses, and so does a batch whose records don't show that the organization's key paid for it, such as one cut off when the run stopped. A batch that failed outright on the organization's key counts as that key's. Once `monthlyUsd` is reached, it stops runs on an organization's own key too: which key a batch gets is only known when it starts. When the deployment's cap stops a run, the summary says that cap is reached, but not its amount or what other tenants spent: from the amount and its own spend, an organization could work out what the others spent. The dashboard's Settings page and `lgtmoose settings` don't show it either: there `budgets.monthlyUsd` is the organization's own, or not set. The deployment's logs, alerts and metrics have the amount. When the organization's own stops one, the summary says the workspace reached its monthly review budget: an owner can raise the setting, up to the organization's monthly budget.

### How the cost is estimated

Each batch's cost is the tokens its harness reported (input, output, cache reads and cache writes) times its price, in USD per million tokens. A failed batch counts the tokens of every turn that reported them, such as an invalid answer and its repair, each turn once. A batch that fell back from a shared provider to the next one also counts what the first attempt reported, for example a `shallow` answer or the turns before it hit a limit, at the price for that provider. The default prices are the list prices of the Claude models the tiers map to by default:

| Tier       | Input | Output | Cache read | Cache write | Used by                                                                                                        |
| ---------- | ----- | ------ | ---------- | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `fast`     | 1     | 5      | 0.10       | 1.25        | reply judge, ticket checker, named checks, recheck, explainer, bootstrapper, verification planner, walkthrough |
| `standard` | 3     | 15     | 0.30       | 3.75        | reviewer                                                                                                       |
| `deep`     | 5     | 25     | 0.50       | 6.25        | verifier                                                                                                       |

With no `budgets.prices` for a tier, a batch costs the default price of its model's family, read from the model's name: Haiku's is the `fast` row, Sonnet's `standard` and Opus's `deep`. So a reviewer on `claude-opus-5-5` costs the Opus price on the `standard` tier, and, with one tenant, one on Haiku the Haiku price. Otherwise it costs its tier's default:

- a name or alias says its family when the family's name is in it (`claude-opus-5-5`, `us.anthropic.claude-sonnet-4-6`), and `best` says Opus. One that says more than one, such as `opusplan`, costs the most expensive of them;
- a name that says none of the three, such as a Codex or Grok model's, and a tier left to the CLI's own model or `default`, cost the tier's default.

On a deployment with several tenants, a batch never costs less than its tier's default unless the deploy config sets a lower price: a cheaper model counts at the tier's default, whether an organization or the deploy config chose it.

The model is the one the settings give the provider that ran the batch, read when the run settles: outputs don't name their model, so a model changed while a run is in flight prices that run too (with several tenants, still at the tier's default or more). Before a batch runs, which provider it ends on isn't known, so the estimate is the most expensive of what the shared providers' models for that tier cost. Runs already settled keep the cost they settled at.

Set `budgets.prices` for other models or a negotiated price, per tier and per field. A price you set applies whichever model the tier runs, on every provider, and the tier's unset fields keep the tier's defaults. On a deployment with tenants, only the deploy config sets them: `PUT` and `lgtmoose settings set` refuse a tenant's, and one stored before is ignored until it's unset. The same price applies to an API key, Bedrock and a plan sign-in, so a cap means the same whichever provider ran. For a plan, the estimate is what the same tokens would cost at API prices. A batch whose harness reported no tokens counts at its reported cost, or else at 60,000 input and 6,000 output tokens.

Some paid work can't be counted, because the CLIs report usage only when a turn ends. A batch then counts only the turns that did report theirs. With none, it counts as one that reported no tokens, or as nothing if the next provider took over. What can't be counted:

- **A turn that was cut off**, by the batch's time limit for example.
- **A sandbox task that was killed** before it wrote its output.
- **A turn that ended in an error without reporting its usage**, such as a Codex turn that failed at a limit.
- **Grok Build versions that don't print usage.**

LGTMoose warns when a billed provider (not a person's plan) runs a tier on a model whose name says none of the three families and `budgets.prices.<tier>` sets no price for that tier: on the dashboard's Settings page by that model setting (by the prices for a Bedrock or Vertex provider, whose models are in the deploy config), in the Usage page's spend section, and from `lgtmoose settings set` or `unset` when the change causes it. On a deployment with tenants, the warning says only the deployment can change the price. A model set to a Bedrock application inference profile ARN never names a family, so its tier costs the tier's default and is always warned about until `budgets.prices.<tier>` sets a price for it. It doesn't check personal providers, a tier left to the CLI's own model, or a price that is set but wrong.

### When no monthly cap is set

No monthly cap is set by default. When a shared provider is billed for use (not a person's plan), LGTMoose says so while there's none, or it's set only as a runtime setting and so has [no alarm of its own](#alerts), and names each [`access`](access.md) setting that sends reviews from people's own credentials to it (`whenMissing: "notify"`, `whenLimited: "shared"`, `bots: "shared"`), with who pays (NIC-2606). `lgtmoose deploy` prints both, from the deploy config only: a cap set with `lgtmoose settings` isn't in it. With the deprecated `personalCredentials`, only `lgtmoose deploy` names all of them. Org owners see them on the dashboard's Settings and Usage pages, and `lgtmoose settings set` or `unset` prints one that the change causes. On a deployment with tenants, only `lgtmoose deploy` says it, never an organization's dashboard. These are notes: nothing is stopped, and nobody is notified.

On AWS, one alarm works without a cap: the one for [a sudden rise in spend](#a-sudden-rise-in-spend). It only warns, and spend that grows slowly doesn't set it off. Docker compose has no such warning.

### What happens at a cap

The prepare step checks the caps before any batch is dispatched:

1. It reads what's been spent from the spend ledger (`spend_ledger`): each run's reservation until the run settles, then its reported cost. A reservation counts until it's settled, however long that takes: it's made only just before batches are dispatched, so it stands for spend that happened. The post step settles a run. The reconciler settles one that post never reached (a newer push stopped it, or it failed after its batches ran) or couldn't settle, once it's 6 hours old, or sooner for [a review stopped by hand](#stop-reviews-now) on AWS, from its batches' outputs; a batch that left no output counts at the run's average estimate per batch. What else it needs is on the run's ledger row, as batch numbers and a cap, because the reconciler may not read a run's prepared review on AWS: which batches were reviews, ran on the author's credentials only or were left out for the author's budget, where the shared providers' attempts start, and the repository's own cap. When the row doesn't have it (it was reserved before this was kept, its prepare step was retried after it had finished and planned other batches, or it's damaged), every batch the row reserves counts, unless its attempts show the author paid for it, so the run usually comes out high. It can come out low when the retry planned more batches than were reserved, or when the config now starts the shared providers' attempts elsewhere. With or without it, a run can come out low when a costly batch left no output. Docker compose reads the prepared review when the row doesn't have it. The reconciler logs `noFacts` for a run it knew nothing of this about, as for every bootstrap. When it can't read a batch's output for another reason than that it's missing, such as a brief storage error, the run stays at its reservation until a later pass, logged as `stale spend waits for records it couldn't read` with the records' names. So does a prepared review that docker compose needs and can't read. Once the run is 12 hours old it's settled without them, and a batch whose output it couldn't read counts at the estimate. A missing or damaged output doesn't wait. The post step does the same: when it can't read a batch's output or attempt records for such a reason, it still posts the review and leaves the run at its reservation, logged as `spend not settled` or `batch attempts not read`, for the reconciler to settle as above. So does a bootstrap's last step, logged as `bootstrap spend not settled`. For a run it settles, `stale spend records not read` names the batch outputs, or what the row should hold (`settle_facts`), it couldn't read. When it can't read an attempt record or the record of a batch that never started, the run stays at its reservation, is logged as `stale spend not settled` without the record's name, and is tried again on the next pass. When a run stops because an organization's own key is paused, the workflow's fail step records which batches never started, and those cost nothing, for the deployment or the organization.
2. It estimates each review batch at the deployment's average settled cost per review batch over 30 days, once it has 10 review batches of history, and at 100,000 input and 20,000 output tokens before that, at the price [above](#how-the-cost-is-estimated): $0.60 at Sonnet's default prices. The average is taken from review batches only, so the small fast-tier batches (reply judgements, ticket checks, the verification plan, the walkthrough) don't pull it down. Those, and the verifier, are always estimated at 60,000 input and 6,000 output tokens. These aren't in the average either: a review batch that failed, whatever it reported (it may have stopped after one cheap turn), one that left no output or whose harness doesn't report tokens, one its PR author's own credentials paid for, a run settled before this average was kept, a run the reconciler settles without knowing which batches were reviews, and a bootstrap. Runs settled before this upgrade can still include review batches that failed or reported no usage, and leave the average after 30 days. The caps still count each run's whole settled cost.
3. It keeps the batches that fit under every cap, in this order: replies to judge, `explain`s, linked tickets, then the review's batches in plan order (riskiest files first), then the recheck, the verification plan and the walkthrough. It reserves their estimate. The last three are dropped quietly: with only those left out, the review isn't a capped one, and with any review batch left out, they don't run.

Checking and reserving happen under one database lock per tenant, so two of a tenant's runs prepared at once can't both use the same headroom. Runs of different tenants don't wait for each other: those prepared at the same moment can together pass `monthlyUsd` by up to what they reserve, and every later run counts them. A run can still end past a cap, by the difference between its estimate and what its batches used. That can be several times the estimate when a PR's batches cost much more than the average, or before the deployment has history of its own. Runs that start before earlier ones settle add up: each counts the others at their estimates. A batch that's already running always finishes.

A prepare step that fails after it reserved is retried, and the retry may plan other batches: someone replied in between, say. Its reservation replaces the earlier one, which doesn't count against it in any cap, and a review's retry that ends with nothing to run leaves nothing reserved. Once a prepare step has finished, its batches may start, so the reservation stays: a retry after that, when the step finished but couldn't report it, can run other batches than are reserved until the run settles.

A run whose prepare step never finished keeps nothing reserved: the reservation is dropped when the run fails, or when a stopped run's prepare step fails. If the step finished but its batches couldn't start, because a newer push had stopped the run, a later try of the step failed, or the step never got to report and timed out, the run stays at its reservation until the reconciler settles it, and each batch that never started costs nothing. On docker compose, a stopped run's post step settles it, at nothing for each batch that never started. When a docker compose runner stops mid-run, the next runner fails the run, unless a newer push had already stopped it, and the reconciler settles it the same way, as it does a run that breaks off on an error in a live runner; a batch that may have started counts, even if its sandbox never ran. When neither happens, such as for a run stopped between two tries of the step, or whose prepare task died after it was stopped, the reconciler drops the reservation once it's 6 hours old, and logs `reservation dropped, prepare never finished`. It does the same when dropping it earlier failed (`reservation not released`). A run that an older version of LGTMoose reserved doesn't say whether its prepare step finished, so the reconciler settles that one instead, usually at its reservation. On docker compose, a run whose batches couldn't be recorded because of a database error is also settled at its reservation.

Batches that don't fit aren't dispatched. The run posts an incomplete review:

- the check run is titled **Spend cap reached**. Like any incomplete review it asks a person to look (`action_required`, or neutral with `gate.check_run: optional`), so a required check doesn't pass on a review that didn't run;
- the summary says which cap was reached (its amount too, but for the deployment's own on a deployment with tenants), how many batches didn't run, and when it resets;
- the status label is the pending one, and nothing is approved;
- the files that weren't reviewed are reviewed by the next run, and the head doesn't count as reviewed. On a large PR, `@lgtmoose review` can [finish](commands.md#finishing-an-incomplete-review) a first or full review a cap stopped.

A run that would run nothing at all, on a head whose last posted run was already stopped by the same cap, posts nothing: the PR already says why. A run for replies or an `explain` that a cap stops entirely also posts nothing, so the PR's review isn't replaced; the replies wait for the next run. The reconciler asks for one once a day (UTC) while the PR's newest run was turned away for a cap, leaving out runs that only decided again. While the cap stays full, each one ends without a model call. On a commit that's already reviewed, with the same diff, a reply is judged and the decision made again when a judge batch still fits, without reviewing code.

`@lgtmoose review` on a commit that's already reviewed still decides again past a cap when the last decision is out of date: a finding was answered or reopened since, a verify run changed what blocks, or that decision counted another reviewer's comment. So does a verify run's own decision. Deciding calls no model by itself. Work that does, such as rechecking a fix claim, judging a reply or asking a named check, still needs room under the cap: a finding stays open, and a named check with no result for the commit, and no last decision there that still stands, doesn't pass and says it wasn't checked. A workspace's own review-unit budget stops these runs like any other, and so does its dollar budget, unless the pull request's runs for the day are used up or another cap is further over: then the run decides, and still spends nothing.

`@lgtmoose review` or `@lgtmoose full review` from someone with write access, as GitHub says now, runs once past the PR's own caps. The monthly caps always apply, whoever asks.

### Alerts

After each run settles, the control task logs `spend cap alert` as the deployment's or a repository's monthly spend passes 50%, 80% and 100% of its cap. The reconciler logs it for the runs it settles. On a deployment with tenants, it reads the other tenants' totals once per pass and adds what it settles itself, so when other runs reserve or settle during a pass, its alerts and `BudgetUsed` can be a little out of date: a threshold can be alerted twice or missed, and the next run the post step settles puts the metric right. Caps are always checked against a fresh total. The deployment's spend is all its tenants' together, less what ran on an organization's own key. A repository's cap is the lowest that applies: the deployment's, its own or its organization's cap per repository. These alerts are for whoever runs the deployment, so an organization's own daily and monthly budgets have none. On AWS it also writes the `BudgetUsed` metric (percent of `monthlyUsd`, namespace `LGTMoose`), and with `monthlyUsd` set the Workflow stack alarms at 50, 80 and 100. Those alarms notify the topic in `alarms`, like the others.

**A cap needs to be in the deploy config to have alarms.** On AWS:

| `budgets.monthlyUsd` is set | What stops reviews                   | Alarms                                                |
| --------------------------- | ------------------------------------ | ----------------------------------------------------- |
| in the deploy config only   | the deploy config's cap              | at 50%, 80% and 100% of it                            |
| as a runtime setting only   | the runtime setting                  | none for the cap: the alert is logged, nobody is told |
| in both                     | the runtime setting, higher or lower | at 50%, 80% and 100% of the runtime setting           |

A runtime setting is one set with `lgtmoose settings` or on the dashboard's Settings page. To have a cap with alarms, set `budgets.monthlyUsd` in the deploy config and deploy. The runtime setting still applies over it until you `unset` it. With both set, the alarms' descriptions name the deploy config's amount, though they go off by the runtime one. On a deployment with tenants, an organization's runtime setting caps only its own spend, and the alarms follow the deploy config's cap alone.

Docker compose has no alarms, wherever the cap is set: look for `spend cap alert` in the runner's log.

### A sudden rise in spend

On AWS, `SpendRiseAlarm` in `Lgtmoose-Workflow` goes off when today's estimated spend passes both $50 and three times the recent daily average. It works with a monthly cap or without one, in every profile, and notifies the topic in `alarms`, like the others. Without `alarms`, it only changes state in CloudWatch, and nobody is notified. It only warns: no review is stopped or delayed. To stop them, see [Stop reviews now](#stop-reviews-now).

- **What counts.** The [estimated cost](#how-the-cost-is-estimated) of settled runs, for all tenants together, less what ran on an organization's own key. A shared provider on a plan sign-in counts at what its tokens would cost at API prices, as in the monthly cap, though nobody is billed for them. Batches on people's own credentials settle at $0, with one exception: where `whenLimited: "shared"` or the deprecated `personalCredentials` lets a batch move on to a shared provider, one that a newer push cut off can have no record of who paid. It then settles at its reserved estimate, as in the monthly cap. A run counts once it's settled, on the UTC day it was prepared. Unlike in the monthly cap, a reservation doesn't count, because until a run settles nothing says whether it ran on a person's own credentials.
- **The average.** It's over the 7 UTC days before today, starting from the first of them with any spend. A day without spend after that counts as $0. A deployment with no spend in those 7 days has no average, so its limit is $50. An expensive day raises the limit for the 7 days after it: one $700 day in a week of small ones makes it about $300. If that was the only day so far, the average is $700, so the limit is $2,100 the next day and falls from there.
- **How late it is.** Each reconciler run checks it: every 30 minutes by default, and as rarely as you set `reconcileIntervalMinutes`. So it can be late by that long, plus a few minutes for CloudWatch, after the runs that pass the limit settle. A run settles when its review is posted. One that a newer push stopped settles after 6 hours.
- **How often it notifies.** Once, when the limit is passed. It clears at a later check within the limit, usually the first one after midnight UTC, so a rise that goes on for days can notify once a day. If an earlier day's runs settle late, they change the average, so it can clear and notify again on the same day.
- **What it misses.** Spend that settles only after midnight UTC counts on the day before, which is no longer checked. A run that a newer push cut off settles 6 hours after it was prepared, so one prepared after 18:00 UTC never counts on a day that's checked. When the ledger can't be read, the reconciler logs `daily spend not read` and the alarm stays as it is. So it does while the reconciler fails before it checks, or doesn't run: [`ReconcilerFailingAlarm`](troubleshooting.md#the-reconciler-keeps-failing) goes off after 3 intervals of that.

The amounts are in the reconciler's log, in its `daily spend` lines: `spentUsd`, `averageUsd` and `limitUsd`. The metric is `DailySpendRise` (namespace `LGTMoose`), today's spend as a percent of the limit. They're for whoever runs the deployment: no organization on a deployment with tenants sees them. A cap's alarm and this one can both notify on the same day, for different reasons.

It adds about $0.40 a month on AWS: $0.10 for the alarm and $0.30 for the metric. No setting turns it off or changes its limits. To silence it, disable its actions in CloudWatch (`aws cloudwatch disable-alarm-actions`).

Docker compose doesn't have it, not even as a log line. Set `budgets.monthlyUsd` there.

The dashboard's Usage page shows this month's spend in your repositories against the caps, and the deployment's total to org owners. On a deployment with tenants, that total is the organization's own spend, against its own monthly cap, not the deployment's.

## Stop reviews now

To stop spending on a provider at once, do these in order. Change the setting first: a review that starts while you stop the others would still use the old one.

### 1. Change the setting

An org owner changes these on the dashboard's [Settings page](dashboard.md#runtime-settings) or with [`lgtmoose settings`](commands.md#runtime-settings-lgtmoose-settings), without a redeploy. Each applies to a review whose prepare step starts after the change, never to one already prepared: step 2 stops those. Note the values you have now, so you can put them back.

**To keep reviews off the shared providers**, on a deployment with providers marked `credentials: "personal"`, set the [access policy](access.md#what-the-gate-decides):

```bash
pnpm lgtmoose settings set access.whenMissing '"block"'
pnpm lgtmoose settings set access.whenLimited '"next-personal"'
pnpm lgtmoose settings set access.bots '"skip"'
```

Authors with their own credential are still reviewed on it. Other people's pull requests, bots' and forks' aren't reviewed. `access.whenLimited` can also be `"wait"`. Without providers marked personal, or with the deprecated `personalCredentials`, these settings change nothing: use the next one. They also don't cover a [bootstrap from review history](learning.md#starting-with-your-history), which always runs on the shared providers.

**To stop all reviews' model calls**, set the monthly cap to 0:

```bash
pnpm lgtmoose settings set budgets.monthlyUsd 0
```

- **It stops reviews on authors' own credentials too.** The cap is checked before a batch gets a credential, so no batch starts, whoever would pay. It also covers replies, `explain` and bootstraps, and nobody can lift it with a command.
- **New commits still get a result.** It's an incomplete review that says the cap is reached, and it doesn't approve ([What happens at a cap](#what-happens-at-a-cap)).
- **A review already running finishes its batches.** If its verify step hasn't started, its findings aren't verified.
- **On a deployment with tenants**, the setting stops only that organization's reviews, including those on its own model key, and its new commits get a comment instead of a review. To stop every organization, set `budgets.monthlyUsd: 0` in the deploy config and deploy.

### 2. Stop the reviews that are running

**On AWS**, each running review is an execution of the review workflow. In the Step Functions console, open the review workflow's state machine (it's in the `Lgtmoose-Workflow` stack), filter its executions by **Running**, and stop each one. Or stop them all, with that state machine's ARN:

```bash
STATE_MACHINE_ARN="<the review state machine's ARN>"
aws stepfunctions list-executions --state-machine-arn "$STATE_MACHINE_ARN" \
  --status-filter RUNNING --query 'executions[].executionArn' --output text |
  xargs -n 1 aws stepfunctions stop-execution --cause "Stopped by hand" --execution-arn
```

This also stops a bootstrap that's running. With nothing running, the last command fails on a missing ARN, which is harmless.

**It may still post.** A review whose post step had started finishes it.

LGTMoose cleans up after the others on the reconciler's first run once they've been stopped for 30 minutes, so within about an hour at the default `reconcileIntervalMinutes`. Each run looks up at most 20 reviews that started over 30 minutes ago and haven't ended (20 per organization on a deployment with tenants), so many at once can take longer. For each review it:

- **ends its check** as "Stopped", saying how to ask for the review again. It's `action_required`, which doesn't pass a required check, or `neutral` with `gate.check_run: optional`. When a newer review of the commit has finished, it can show that result instead;
- **settles its cost.** The batches that finished count at what they cost, and any that left no output at the run's average estimate;
- **frees its review slot** and gives back the units it reserved from the organization's pool, on a deployment with tenants.

Until then the review counts against the caps and holds its slot. When LGTMoose can't look executions up, it logs `stopped reviews not looked up` with the error's name. That happens when Step Functions throttles it, for that run only, or while the reconciler's role lacks `states:DescribeExecution`, such as after a deploy that only partly went through. Without the permission, the cost is settled, and the slot freed, only after six hours, the check stays in progress, and the pool's units aren't given back. A bootstrap you stopped isn't looked up either: its cost settles after six hours.

If someone redrives a stopped execution in Step Functions after the clean-up, it runs again without a slot or a reservation. It posts its review only if no newer review of the pull request has posted since, and its cost then replaces the settled one.

**Under docker compose**, restart the runner. It ends its reviews, fails their runs and closes their checks, except that a review already being posted may finish. It needs no other clean-up. The reconciler settles their cost once a reservation is six hours old:

```bash
docker compose restart runner
```

**Some stopped reviews start again by themselves**, on the settings you made in step 1. The reconciler queues these again, for pull requests updated within `reconcileLookbackHours` (24 by default):

- a pull request that still carries its review label, in a repository with `review.trigger: label`. This happens at most once per commit, and not on a bot's pull request;
- a commit whose review was stopped before LGTMoose recorded it, such as a push still in its wait.

It also queues a run for a reply or an `explain` that still waits for an answer, and a new push starts a review as usual.

### 3. Ask for the reviews again

If you set `budgets.monthlyUsd` to 0, put it back first. `unset` returns to the deploy config's value; if you had set another value before, `set` that one:

```bash
pnpm lgtmoose settings unset budgets.monthlyUsd
```

Then comment `@lgtmoose review` on each pull request whose review you stopped. Nothing asks for the rest by itself. A review follows the settings as they are when it starts, so with the access policy above, an author with no credential stored is asked to add one.

## What you can change

- **`profile`**: `lean` or `standard`, above. Switching is a redeploy that keeps the database ([Upgrading](upgrading.md#switching-profile)).
- **`providers[].models`**: the model for each tier. The reviewer runs on `standard`, the reply judge on `fast`.
- **`maxConcurrency`**: fewer batches at once makes a big PR slower but doesn't change its total model usage.
- **`batchStaggerSeconds`**: batches after the first wait this long (30 seconds by default) so they can read the first batch's prompt cache. `0` starts them together, and each one pays to write the shared prompt again. The wait adds wall-clock time, about `(batches − 1) × batchStaggerSeconds`, and does not add model tokens. It's a [runtime setting](commands.md#runtime-settings-lgtmoose-settings): an owner can change it without a redeploy, from the next review.
- **`providers[].thinkingTokens`**: a cap on thinking tokens for a tier, for Claude Code and the Agent SDK. Unset, the model decides. Claude Code ignores it on adaptive-thinking models, such as Sonnet 5.5, where `providers[].effort` is the setting that matters. The cap is per request, so a review that makes more requests can think more in total and cost more, and it can miss findings. Check a value with the eval suite (`pnpm --filter @lgtmoose/evals run eval --thinking-tokens <n>` with `--model` set to a model without adaptive thinking, since Claude Code ignores the cap on the default `sonnet`) and with one real review before leaving it on. Codex and Grok Build ignore it.
- **`providers[].effort`**: the effort for a tier. On Claude Code and the Agent SDK it's `--effort`, and LGTMoose always passes one: `low` for fast, `high` for standard and `xhigh` for deep, unless you set another. On Codex it's the reasoning effort, `low`, `medium` and `high` unless you set another, with `xhigh` and `max` run as `high`. A lower level costs less and can miss findings. Grok Build ignores it.

## What a batch sends the model

Most of a review's model cost is the prompt, not the findings. Each batch pays to write its prompt into the cache, then reads that cache again on every turn of the agent. The prompt is, in order:

1. Claude Code's own instructions and tools. This is the same for every batch and every review on that CLI version, so a later batch can read it from a cache an earlier batch wrote.
2. LGTMoose's reviewer rules and the built-in rule packs. Trusted, and the same on every batch.
3. The shared context: the repository's convention files, the pull request's title and body, and comments that are not attached to a file. A convention file that copies one already read is left out, even with its own title or a few lines of its own (at most a tenth of its lines), and the summary lists it as skipped as a copy. A file that goes only to some batches (see below) hides a copy only when the copy names the same globs, since other batches would miss its rules. Copies don't count against the limits on convention files (20 files, 128 KiB in all). Past those limits, the next 20 matching files are checked for copies; a file with rules of its own, a copy of a file whose cut removed more than a tenth of its lines, and any later match are listed as left out. At most 100 matching files are read, copies included: any match after those is listed as left out too, even a copy. A `REVIEW.md` at the root is read first, then the rest in path order, with the files in `.claude/rules/` and `.github/instructions/` last, so many rule files there can't push out a `CLAUDE.md` or `AGENTS.md`. When more than 20 files match, the root `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md` are read right after `REVIEW.md`, so many files in `.cursor/rules/` can't push them out either. That counts every file the globs match, before front matter or copies are looked at, so it can apply to a repository with 20 files or fewer that go to a review. A `.cursor/rules/` file that copies a root file is then the one skipped, with the few lines of its own. A bot comment's `<details>` block and HTML comments are left out. This text is the same on every batch of one run. When a run has more than one batch, Claude Code sends it as its own turn and returns an empty findings list; the diff comes in the next turn of the same session. A run with one batch sends it at the start of that batch's prompt, since no other batch would read the cache.
4. This batch only: the convention files of its files' directories, the convention files whose globs match its files, its learnings, the inline comments on its own files, and its diff.

The convention files of a batch's directories are the `REVIEW.md`, `AGENTS.md` and `CLAUDE.md` files in the directories above the files it reviews, read at the pull request's base. A batch gets one only if it reviews a file under that directory, so one package's rules aren't sent with another's code. Each batch gets at most 10 of them and 32 KiB in all, apart from the limits on the shared files, and the nearest directories come first. A copy of a shared file, or of one from the same directory or a directory above it that the batch already has, is skipped. The summary lists what any batch left out or skipped, as for the shared files. A repository that sets its own `conventions` list gets none.

A convention file can name the files it covers in its front matter, as `.cursor/rules/*.mdc` files do:

```text
---
globs: src/api/**, **/*.sql
alwaysApply: false
---
```

Such a file goes only to the batches that review a file one of its globs matches. `globs` is a comma-separated string or a YAML list. Two other names for it work the same way: `paths`, as in `.claude/rules/**/*.md` files, and `applyTo`, as in `.github/instructions/**/*.instructions.md` files. A file with more than one of them covers the globs of all of them.

A `*.instructions.md` file with `excludeAgent: "code-review"` isn't read, and isn't in the summary. With any other value it is.

- **How globs match.** From the root of the repository, as in `skip`: `*` and `*.ts` match only files at the root, and `**/*.ts` matches at any depth. Under `paths`, a glob with no `/` matches at any depth, so `*.ts` there means `**/*.ts`. `**` spans folders only as a whole part, so write `src/**/*.ts`, not `src/**.ts`. A glob that starts with `!` matches every file outside it and takes nothing away from the other globs in the list.
- **Files that go to every batch, in the shared context.** One with `alwaysApply: true`, one with no globs (even when it has a `description`), and one whose front matter can't be read or used: invalid YAML, more than 4,096 characters of front matter, more than 50 globs, or one glob that can't be used. That's a glob that is over 200 characters, starts with `/`, or has a `..` part, a space, a quote, `;`, `|`, a backslash, parentheses, square brackets or braces with nothing to choose from (`*.{ts}`). It's also one whose last part has no `*`, no `?` and no file extension, such as `src/api`, `src/{api,lib}` or `.github`: write `src/api/**` for a folder. A rule file in a package's own dot folder (`packages/a/.cursor/rules/`) goes to every batch too. So do globs that take over a quarter of a second to match, in each batch's own part.
- **Limits.** The limits on the shared files (20 files, 128 KiB in all, 100 files read) cover both kinds together. A file that was read and matches none of the files under review doesn't count against the first two and isn't in the summary: nothing was cut. A file that wasn't read because of the limits is listed as left out, since its globs aren't known. So is one whose front matter would be cut.

Each verifier batch's prompt also has the shared convention files, the repository's own rule packs, and the directory files and files with matching globs for the files its findings cite, as they were read for the review and within the same limits.

Because batches used to start together, none of them could read another's cache, and each one wrote the whole prefix. With `batchStaggerSeconds` above 0, batch 0 writes it and the others read it, which is about a tenth of the write price. A pull request's inline comments used to be copied into every batch; now a batch only sees the ones on its files.

A 33-file review of four batches (Sonnet 4.6, before this split) cost $2.30 of model usage: about $1.25 to write the prompt cache, $0.35 to read it back, and $0.69 of output, nearly all of it the model's thinking. Each batch's first request was 70k to 82k tokens, and the four batches started within two seconds, so each one wrote that prefix itself. The same pull request after this change, still four batches on Sonnet 4.6, settled at $0.90. The first batch wrote a 25,355-token shared prefix and the other three read those 25,355 tokens on their first request, writing none of it. Capping that review's thinking at 2000 tokens per request did not make the next run cheaper: its review turns thought 33,536 tokens against 24,888, because it made more requests, and it settled at $1.23. It also did not raise the blocking finding the uncapped run raised. The eval suite at that cap, on the 17-fixture public set at the time, still found 17 of 17 seeded problems, with no false positive and the same 82.4% severity accuracy, and the fixtures cost $1.14 against $1.38. The cap is left unset.

`--effort medium` (Claude Code's effort setting, with no thinking cap) made one batch of that review cheaper: its two turns cost $0.46 and the review turn thought 7,191 tokens, against about 15,700 with no effort setting, and it filed no findings. The public eval suite at that effort found 16 of 18 seeded problems (it missed `env-var-undefined` and `unawaited-write`), with 1 false positive and 93.8% severity accuracy, and the fixtures cost $1.03. A second public run at that effort found 18 of 18, with 1 false positive, 83.3% severity accuracy, and a fixture cost of $1.01. The public saved-card fixture was found in both of those runs. A private checkout kept outside this repository missed its own saved-card finding on 0 of 3 runs either way, so that checkout does not separate the two settings. One of the two public runs missed two seeded problems, so effort is left unset.

That measurement predates `providers[].effort`. LGTMoose now passes `--effort high` for the standard tier, not `medium`, because a newer model given no effort setting thought too little to find anything.

A one-hour prompt cache (`ENABLE_PROMPT_CACHING_1H_BEDROCK` on Claude Code 2.1.311) was measured on that same batch, twice, ten minutes apart, with no thinking cap. The first run wrote 27,393 one-hour tokens on the shared turn and 22,711 on the review turn, none of them at the five-minute price, and cost $0.61. Ten minutes later the second run read those 27,393 tokens for $0.010 and wrote 23,200 new one-hour tokens, and cost $0.33. The shared prefix was reused after a five-minute cache would have expired. The one-hour price also applied to each turn's new tokens, not to the shared prefix alone. At about $3 per million input tokens, the first run's one-hour writes cost about $0.11 more than five-minute writes, and the second run saves about $0.04 against a five-minute cache after its own one-hour writes. That does not repay the first run. A second pair of replays, also ten minutes apart, wrote about 38,000 one-hour tokens on both runs instead of reading the first write. The one-hour cache is left unset.

- **`maxReplyJudgements`**: replies judged per run, 10 by default. 0 turns the reply judge off.
- **`learnings.embeddings`**: `none` (the default) ranks learnings by keywords with no calls; `bedrock` or `openai` add an embeddings call per batch, and when a learning is first ranked.
- **`tickets`**: off unless set. With Linear, each linked ticket (up to `maxPerPullRequest`, 3 by default) costs one fast-tier run per commit reviewed, and another when a base branch change alters its diff, plus a Linear API call. See [Ticket coverage](tickets.md).
- **`verify_plan`** (in `.lgtmoose.yaml`): off unless a repository opts in. One fast-tier run per head commit reviewed, and another when a base branch change alters its diff; later runs at that head reuse its plan.
- **`walkthrough`** (in `.lgtmoose.yaml`): on unless a repository turns it off. One fast-tier run per full review, none on an incremental one. Its prompt is about 750 tokens of instructions plus the PR's title, body (at most 4,000 characters) and file list (at most 300 files): about 1,500 tokens for a 20-file PR with a 2,000-character body, and about 7,000 at the caps with typical path lengths; longer paths add more. Claude Code adds its own instructions and tools: about 15,000 to 18,000 characters, depending on the model, or roughly 4,000 to 4,500 tokens at four characters a token. That was measured in the request Claude Code 2.1.332 sends for a batch; another version's can differ. That comes to about $0.01 a full review at the default `fast` prices, output included. The token count and the cost are estimates.
- **`budgets`**: hard caps on model spend per PR, per repository and per month (above). `budgets.verifyPerRepoMonthlyUsd` caps verify runs' runner compute per repository per month, 20 USD by default; see [Runner compute](verify.md#runner-compute).
- **`.lgtmoose.yaml`**: `skip` globs keep files out of the review, so they cost nothing; `budgets` lowers the repository's caps.
- **`review.trigger` and `review.on_push`** in `.lgtmoose.yaml`: review only when a PR is ready (a label, a command or a trusted agent), and only once unless asked again. A PR with ten work-in-progress pushes then costs one or two reviews instead of ten. A run that waits costs one short control task and no model time. See [When reviews run](commands.md#when-reviews-run).
- **`review.skip_target_branches`**: don't review a promotion pull request, such as `main` into `staging`, whose changes were reviewed already, unless someone asks. See [Skipping promotion pull requests](commands.md#skipping-promotion-pull-requests).
- **`review.wait_for_checks`** in `.lgtmoose.yaml`: review only once the PR's CI passes, so a push whose tests fail costs no model time. A run that reads the checks and waits costs one short control task. See [Waiting for CI](commands.md#waiting-for-ci).
- **`reviewDebounceSeconds`**: how long a push waits for the next one before its review starts (60 by default, up to 1800). A longer wait folds more pushes into one review. On a deployment with tenants, only the deploy config sets it.
- **Incremental reviews**: after the first review, a push reviews only the files whose change moved, and a superseded run's finished batches are reused while the base branch, config and rule files are the same. Each also re-reads related code, at most 400 lines a run, about 5,000 input tokens for typical code; the limit is in lines, not tokens (`review.related_code: false` turns it off; see [Incremental reviews re-read related code](commands.md#incremental-reviews-re-read-related-code)). A large PR (`review.full_before_approval_lines` in `.lgtmoose.yaml`, 400 changed lines by default) is approved only after a full review of its head, which the reconciler queues (or someone asks for with `full review`): one full review per head approved, which counts against the PR's spend caps. A head where the PR's change is the same as at its last full review needs none. With `review.full_before_approval: after_large_changes`, nor does one where [little changed since](commands.md#when-a-full-review-counts-after-a-small-change), and where only some files need another look, the queued review reads just those. `0` turns it off. See [A large PR's approval](commands.md#a-large-prs-approval-waits-for-a-full-review).

The `review` and `full review` commands start a run on request; only the PR's author or someone with write access can use them, so people commenting on a public repository can't spend your model budget.
