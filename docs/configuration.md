<!-- Generated from packages/config by `pnpm --filter @lgtmoose/config docs`. Don't edit by hand. -->

# Configuration reference

Reference for every key in `lgtmoose.config.ts` and `.lgtmoose.yaml`, validated with zod at read time and backed by JSON Schemas for editor autocomplete.

Both configuration files fail fast with exact key paths on invalid values, using the schemas in `packages/config/schema/`.

## `lgtmoose.config.ts`: the deployment

One per install, in your checkout. `lgtmoose setup` writes it; `lgtmoose deploy` reads it. Export the config through `defineConfig` from `@lgtmoose/config`.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `region` | string matching `^[a-z]{2}(-gov)?-[a-z]+-\d$` | `"us-east-1"` | AWS region for every stack and secret. |
| `profile` | `"lean"` or `"standard"` or `"cloud"` | `"lean"` | lean: one NAT instance, RDS PostgreSQL on db.t4g.micro in one AZ, sandbox subnet and VPC endpoints in one AZ, one egress proxy task, short log retention. standard: a NAT gateway per AZ, RDS PostgreSQL on db.t4g.small with a Multi-AZ standby, two proxy tasks, longer retention and extra alarms. cloud: Multi-AZ and HA infrastructure like standard for multi-tenant LGTMoose Cloud deployments, where allowedOrgs may be omitted or empty. Switching between lean and standard or cloud is a redeploy that keeps the database; see docs/upgrading.md. |
| `allowedOrgs` | list of string matching `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$` | `[]` | GitHub orgs or users whose repositories LGTMoose reviews. Required for lean and standard; may be omitted or empty when profile is cloud. |
| `providers` (required) | list of object, at least 1 |  | Model providers in fallback order: a rate limit, a used-up plan or a rejected credential moves a run to the next one. |
| `providers[].id` (required) | string matching `^[a-z][a-z0-9-]{0,31}$` |  | Your name for the provider. Its credential is stored as lgtmoose/provider/&lt;id&gt;, and roles refer to it. A personal provider can't be called "person". |
| `providers[].harness` (required) | `"claude-code"` or `"codex"` or `"grok-build"` or `"agent-sdk"` |  | The agent that runs the review: claude-code, codex, grok-build or agent-sdk. |
| `providers[].credentials` | `"shared"` or `"personal"` | `"shared"` | shared: one credential for the deployment, reviewing everyone's PRs. personal: each PR author stores their own (lgtmoose auth &lt;harness&gt; --mine), used only for the PRs they open. |
| `providers[].auth` (required) | any |  | How the harness signs in. Each harness accepts only some methods. A personal provider may list several: what a person may store for it, such as ["oauth-token", "api-key"]. |
| `providers[].models` | map of `"fast"` or `"standard"` or `"deep"` to string matching `^[\w.:@/[\]-]{1,128}$` |  | Model per tier (fast, standard, deep). Tiers left out use the harness default: haiku, sonnet and opus for Claude Code and the Agent SDK, the CLI's own model for Codex and Cursor. |
| `providers[].thinkingTokens` | map of `"fast"` or `"standard"` or `"deep"` to integer, 1024 to 128000 |  | Cap on thinking tokens per tier (fast, standard, deep), at least 1024. Tiers left out keep the model's own thinking. The Claude Code and Agent SDK harnesses pass it to Claude Code as `MAX_THINKING_TOKENS`, which Claude Code ignores on adaptive-thinking models, such as Sonnet 5.5: there `effort` is the setting that matters. Codex and Grok Build ignore it. |
| `providers[].effort` | map of `"fast"` or `"standard"` or `"deep"` to `"low"` or `"medium"` or `"high"` or `"xhigh"` or `"max"` |  | Claude Code's --effort per tier (fast, standard, deep): low, medium, high, xhigh or max. Tiers left out use low, high and xhigh. Claude Code skips it for a model without effort support. Claude Code and the Agent SDK honor it; Codex and Grok Build ignore it. |
| `providers[].vertex` | object |  | Google Cloud settings, for auth: "vertex" only. |
| `providers[].vertex.region` | string matching <code>^(global&#124;us&#124;eu&#124;[a-z&#93;+-[a-z&#93;+\d+)$</code> | `"global"` | CLOUD_ML_REGION: global, a multi-region (us, eu) or a region (us-east5). |
| `providers[].vertex.projectId` | string matching `^[a-z][a-z0-9-]{4,28}[a-z0-9]$` |  | Google Cloud project. Defaults to the stored service-account key's project_id. |
| `providers[].concurrency` | integer, 1 to 64 |  | Sandbox tasks that may use this provider's credential at once, across reviews. |
| `roles` | map of `"reviewer"` or `"crossFile"` or `"verifier"` or `"replyJudge"` or `"ticketExtractor"` to string | `{}` | The provider id each role starts on. A role left out starts on the first provider; the others follow as fallbacks. |
| `maxConcurrency` | integer, 1 to 64 | `4` | Most review batches of one PR run at once. Lower when the reviewer credential's concurrency is lower. |
| `batchStaggerSeconds` | integer, 0 to 120 | `30` | Seconds batches after the first wait before starting, so they read the first batch's prompt cache. 0 starts every batch at once. |
| `reconcileIntervalMinutes` | integer, 5 to 1440 | `30` | Minutes between reconciler runs, which catch missed webhooks and drifted status labels, and queue the full review a large PR's approval waits for (so approval can come up to this long after the run that held it). |
| `reconcileLookbackHours` | integer, 1 to 720 | `24` | Hours back the reconciler queues reviews for: only PRs updated within this window. At least the interval. |
| `feedback` | object | `{"acceptanceThreshold":0.5,"minSamples":3,"maxCommentsPerRun":100}` | Feedback signals: how often findings are accepted per rule category, from fixes, declines and 👍/👎. Signals only; see docs/feedback.md. |
| `feedback.acceptanceThreshold` | number, 0 to 1 | `0.5` | Acceptance below which a rule category is flagged for a person to look at. |
| `feedback.minSamples` | integer, 1 to 10000 | `3` | Accepted plus rejected findings a category needs before it's judged. Acceptance is smoothed with a prior, so a small number doesn't flap. |
| `feedback.maxCommentsPerRun` | integer, 0 to 1000 | `100` | Most inline comments whose reactions one reconciler run reads (one GitHub call each). 0 stops reading them. |
| `alarms` | object | `{}` | Where alarms notify: an email address (a new SNS topic) or an existing SNS topic. Without either, alarms only change state in CloudWatch. |
| `alarms.email` | string matching `^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$` |  | An address subscribed to a new SNS topic for LGTMoose's alarms. AWS emails it a confirmation link first, and a second one for the coworker's alarms when it's on. |
| `alarms.topicArn` | string matching `^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$` |  | An existing SNS topic for alarms, such as one that already pages your team. |
| `images` | one of the forms below | `{"source":"build"}` | Where the control, egress proxy, sandbox and verify runner images come from: build (from this checkout, the default) or release (a published release, pinned by digest). |
| `images.source` (required) | `"build"` or `"release"` |  | Which form this is. |
| `images.registry` | string matching `^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)*$` | `"ghcr.io/lgtmoose"` | With `source: "release"`. Where the release's images are published. |
| `images.version` | string matching `^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$` |  | With `source: "release"`. The release, such as 0.1.0. It's for the record: the digests decide. |
| `images.digests` | object |  | With `source: "release"`. Each image's digest, from the release notes. Verify them first (docs/releasing.md). |
| `images.digests.control` | string matching `^sha256:[0-9a-f]{64}$` |  | With `source: "release"`. The lgtmoose-control image's digest. |
| `images.digests.sandbox` | string matching `^sha256:[0-9a-f]{64}$` |  | With `source: "release"`. The lgtmoose-sandbox image's digest. |
| `images.digests.egressProxy` | string matching `^sha256:[0-9a-f]{64}$` |  | With `source: "release"`. The lgtmoose-egress-proxy image's digest. |
| `images.digests.verifyRunner` | string matching `^sha256:[0-9a-f]{64}$` |  | With `source: "release"`. The lgtmoose-verify-runner image's digest. Needed only with verify runs enabled. |
| `budgets` | object | `{}` | Spend caps: the most estimated model cost per PR, per repository and per month. A repository's .lgtmoose.yaml can only lower its own. See docs/costs.md. |
| `budgets.perPullRequest` | object | `{}` | Caps per PR per UTC day. `@lgtmoose review` from someone with write access runs once past them. |
| `budgets.perPullRequest.runsPerDay` | integer, 1 to 1000 |  | Most review runs that call a model, per PR per UTC day. |
| `budgets.perPullRequest.costPerDayUsd` | number, 0 to 1000000 |  | Most estimated model cost per PR per UTC day, in USD. |
| `budgets.perRepoMonthlyUsd` | number, 0 to 1000000 |  | Most estimated model cost per repository per UTC calendar month, in USD. |
| `budgets.monthlyUsd` | number, 0 to 1000000 |  | Most estimated model cost for the whole deployment per UTC calendar month, in USD. |
| `budgets.verifyPerRepoMonthlyUsd` | number, 0 to 1000000 | `20` | Most runner compute for verify runs per repository per UTC calendar month, in USD, at Fargate list prices. A verify run that would pass it is blocked. Model spend doesn't count toward it, nor it toward the model caps. |
| `budgets.prices` | object | `{}` | USD per million tokens by model tier, for the cost estimate. Unset fields keep the defaults (Claude list prices). |
| `budgets.prices.fast` | object |  | This tier's prices, in USD per million tokens. |
| `budgets.prices.fast.input` | number, 0 to 10000 |  | USD per million input tokens. |
| `budgets.prices.fast.output` | number, 0 to 10000 |  | USD per million output tokens. |
| `budgets.prices.fast.cacheRead` | number, 0 to 10000 |  | USD per million cache-read tokens. |
| `budgets.prices.fast.cacheWrite` | number, 0 to 10000 |  | USD per million cache-write tokens. |
| `budgets.prices.standard` | object |  | This tier's prices, in USD per million tokens. |
| `budgets.prices.standard.input` | number, 0 to 10000 |  | USD per million input tokens. |
| `budgets.prices.standard.output` | number, 0 to 10000 |  | USD per million output tokens. |
| `budgets.prices.standard.cacheRead` | number, 0 to 10000 |  | USD per million cache-read tokens. |
| `budgets.prices.standard.cacheWrite` | number, 0 to 10000 |  | USD per million cache-write tokens. |
| `budgets.prices.deep` | object |  | This tier's prices, in USD per million tokens. |
| `budgets.prices.deep.input` | number, 0 to 10000 |  | USD per million input tokens. |
| `budgets.prices.deep.output` | number, 0 to 10000 |  | USD per million output tokens. |
| `budgets.prices.deep.cacheRead` | number, 0 to 10000 |  | USD per million cache-read tokens. |
| `budgets.prices.deep.cacheWrite` | number, 0 to 10000 |  | USD per million cache-write tokens. |
| `maxReplyJudgements` | integer, 0 to 50 | `10` | Most replies on LGTMoose's findings judged per run (one fast-tier model call each). 0 turns the reply judge off. |
| `maxExplanations` | integer, 0 to 20 | `5` | Most `@lgtmoose explain` requests a model answers per PR per run (one fast-tier model call each, at most one per finding per commit). 0 keeps the stored-finding reply. |
| `commandAliases` | list of string matching `^(?!-)(?!.*--)(?!.*-$)[A-Za-z0-9-]{1,39}$` | `[]` | Other handles @-commands may use besides the App's own, such as lgtmoose when the App is lgtmoose-&lt;org&gt;. Up to 5 GitHub logins. |
| `commandHint` | boolean | `true` | Reply once per PR when a comment mentions @lgtmoose followed by a whole command where the App is called something else. Turn off if another App called lgtmoose answers on these repositories. |
| `reviewDebounceSeconds` | integer, 0 to 1800 | `60` | Seconds a push's review waits for the next push before it starts. A newer push in that time replaces it. |
| `shadow` | boolean | `true` | Record reviews to the artifact bucket and the log instead of posting them to GitHub. |
| `extraEgressHosts` | list of string matching `^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$` | `[]` | Extra hosts sandbox tasks may reach through the egress proxy, on top of the providers' model APIs. Exact hostnames only. On AWS, requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket; the config doesn't reject such a host. |
| `learnings` | object | `{"embeddings":{"provider":"none"},"maxPendingPerAuthor":5,"repeatThreshold":2,"bootstrapMaxCostUsd":5}` | Learnings: how the learnings for each review batch are ranked, how many pending learnings one author may have, and when repeated rejections make one. |
| `learnings.embeddings` | one of the forms below | `{"provider":"none"}` | How learnings are ranked against a batch's diff: bedrock or openai embeddings, or none for keywords. The provider receives learning text and diffs. |
| `learnings.embeddings.provider` (required) | `"none"` or `"bedrock"` or `"openai"` |  | Which form this is. |
| `learnings.embeddings.model` | string matching `^amazon\.titan-embed-text-v2(?::\d+)?$` | `"amazon.titan-embed-text-v2:0"` | With `provider: "bedrock"`. |
| `learnings.embeddings.model` | string matching <code>^text-embedding-3-(?:small&#124;large)$</code> | `"text-embedding-3-small"` | With `provider: "openai"`. |
| `learnings.maxPendingPerAuthor` | integer, 1 to 100 | `5` | The most pending learnings one author without write access may have in an org. A new learn: past it is refused and nothing is stored. |
| `learnings.bootstrapMaxCostUsd` | number, 0 to 1000 | `5` | The most estimated model cost, in USD, of one bootstrap from a repository's review history (lgtmoose learnings bootstrap). A request can ask for less, never more. |
| `learnings.repeatThreshold` | integer, 2 to 20 | `2` | On how many PRs of a repository findings about the same thing must be declined, disputed or 👎'd before LGTMoose proposes a learning not to raise it. Never for protected categories. |
| `tickets` | object |  | Ticket coverage: check each PR against the tickets it names. Left out: off. The provider receives no code; the model checks coverage in the sandbox. |
| `tickets.provider` | `"linear"` or `"jira"` or `"github-issues"` |  | The ticket system: linear. jira and github-issues aren't built yet. |
| `tickets.maxPerPullRequest` | integer, 1 to 10 | `3` | The most tickets checked per pull request, in the order they're named. Each costs one fast-tier model run per commit reviewed. |
| `tickets.teamKeys` | list of string matching `^[A-Za-z][A-Za-z0-9]{0,9}$` | `[]` | Only these teams' ticket keys count, such as ENG for ENG-123. Empty: any key the provider knows. |
| `tickets.detailsOnPublicRepos` | boolean | `false` | Show tickets' titles, links and requirements in the summary on public repositories too. Off: a public repository's summary shows only each key, its coverage level and how many core requirements look missing. |
| `personalCredentials` | object | `{"claude":false,"concurrency":2}` | Deprecated: use a provider with credentials: "personal" and the access block. claude: true still works for one release, as a personal Claude provider with access notify, shared, shared. |
| `personalCredentials.claude` | boolean | `false` | Review a PR on its author's own Claude token (lgtmoose auth claude --mine), when they stored one. The provider chain stays the fallback. |
| `personalCredentials.concurrency` | integer, 1 to 4 | `2` | Sandbox tasks one person's token may run at once, across reviews. The default, 2, matches other plan credentials. Batches past it wait 5 minutes for a slot, then use the provider chain. |
| `personalCredentials.models` | map of `"fast"` or `"standard"` or `"deep"` to string matching `^[\w.:@/[\]-]{1,128}$` |  | Model per tier (fast, standard, deep) on a person's token. Tiers left out use Claude Code's aliases: haiku, sonnet and opus. |
| `access` | object |  | Access with personal providers: no stored credential, no review. Left out: block, next-personal, skip. See docs/access.md. |
| `access.whenMissing` | `"block"` or `"notify"` | `"block"` | An author with no personal credential stored. block: no review; the PR gets a check run and a comment saying how to add one. notify: the same notice, and the PR is reviewed on the shared providers. |
| `access.whenLimited` | `"next-personal"` or `"wait"` or `"shared"` | `"next-personal"` | An author's credential hit a limit or was refused. next-personal: their next stored personal provider, in config order, then wait for a free slot (a little over an hour), then leave the batch unreviewed. wait: the same, on one only (roles.reviewer's when they stored it, else their first). shared: move to the shared providers. |
| `access.bots` | `"skip"` or `"shared"` | `"skip"` | PRs from bots and forks, which can't store a credential. skip: not reviewed. shared: reviewed on the shared providers. |
| `verify` | object |  | Verify runs: start a pull request's own app with a named environment and test it, for the listed repositories only. Left out: off. Environment values must be test or staging credentials, never production. See docs/verify.md. |
| `verify.enabled` | boolean | `false` | true: repositories in repos may start verify runs, which start a pull request's own code with a named environment. Off by default. |
| `verify.repos` | list of string matching `^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$` | `[]` | Repositories, as owner/name, that may start verify runs: at most 50. Each repository's owner must be in allowedOrgs, and each must also have a verify: block on its base and default branches. Together with verify.hosts, at most 1536 bytes: each name plus one byte for its comma or semicolon, less one when there are hosts. |
| `verify.hosts` | list of string matching `^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$` | `[]` | Egress hosts this deployment approves for verify environments: at most 20. A repository's verify.hosts must each be listed here. Exact hostnames; GitHub's are refused. On AWS, requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket; the config doesn't reject such a host. |
| `verify.images` | list of object | `[]` | Base images a verify run's start commands may run in: at most 10, each a name and an image on public.ecr.aws pinned by digest. A repository's verify.image names one. Each gets its own runner task definition. At least one when verify runs are enabled. |
| `verify.images[].name` (required) | string matching `^[a-z][a-z0-9-]{0,31}$` |  | The name a repository's verify.image uses, such as node24: lowercase letters, digits and hyphens, up to 32. |
| `verify.images[].ref` (required) | string matching <code>^(?:(?:(?:[A-Za-z0-9&#93;(?:[A-Za-z0-9-&#93;*[A-Za-z0-9&#93;)?(?:\.[A-Za-z0-9&#93;(?:[A-Za-z0-9-&#93;*[A-Za-z0-9&#93;)?)+&#124;localhost&#124;\[[A-Fa-f0-9:&#93;+\&#93;)(?::[0-9&#93;+)?&#124;[A-Za-z0-9&#93;(?:[A-Za-z0-9-&#93;*[A-Za-z0-9&#93;)?:[0-9&#93;+)\/)?[a-z0-9&#93;+(?:(?:[._&#93;&#124;__&#124;-+)[a-z0-9&#93;+)*(?:\/[a-z0-9&#93;+(?:(?:[._&#93;&#124;__&#124;-+)[a-z0-9&#93;+)*)*(?::[A-Za-z0-9_&#93;[A-Za-z0-9_.-&#93;{0,127})?(?:@sha256:[0-9a-f&#93;{64})?$</code> |  | The image on public.ecr.aws, pinned by digest, such as public.ecr.aws/docker/library/node:24-slim@sha256:.... It must have an arm64 variant and /bin/sh. |
| `dashboard` | boolean | `true` | Deploy the dashboard (Lgtmoose-Dashboard): a CloudFront site where members of allowedOrgs sign in with GitHub and see open findings and review runs for the repositories they can see. false: no dashboard stack. |
| `coworker` | object | `{"enabled":false,"monthlyCapUsd":100,"admins":[],"auditRetentionDays":90,"caps":{"maxToolCalls":20,"maxTokens":400000,"maxSeconds":120,"maxCostUsd":1},"sources":[],"allowedTools":[],"linkHosts":[]}` | The coworker, which answers people in chat. Its own stack; the reviewer's stacks don't change when it's on. Its alarms notify `alarms.topicArn`, or, for `alarms.email`, a topic of its own, whose confirmation link AWS emails separately. It refuses guests, people from other workspaces, and channels shared with another workspace (Slack Connect); to tell, it reads each question's channel, which needs the Slack app's `channels:read`, `groups:read`, `im:read` and `mpim:read` scopes. Install the Slack app in one workspace: an Enterprise Grid org-wide install isn't supported, and each question there gets a reply that says an admin must install it in one workspace, while the worker logs why. Turning it off later leaves the stack deployed: delete Lgtmoose-Coworker in CloudFormation. |
| `coworker.enabled` | boolean | `false` | Deploy the coworker stack (Lgtmoose-Coworker). Create its Slack app from the manifest the stack serves at its SlackAppManifestUrl output, which points the app's events, interactivity and `/coworker` command at the stack. It answers in Slack once its chat secret holds the Slack app's bot token, bot user id and signing secret. |
| `coworker.model` | object |  | The coworker's model. Needed when the coworker is enabled. |
| `coworker.model.provider` | `"anthropic"` or `"bedrock"` | `"anthropic"` | anthropic: the team's Anthropic API key, from the coworker's chat secret (`anthropicApiKey`). bedrock: Amazon Bedrock in this account and region, through the worker's role; no key. |
| `coworker.model.id` | string matching `^[\w.:@/-]{1,128}$` |  | The model id, as the provider names it. On Bedrock, the coworker calls Claude in Amazon Bedrock (the `bedrock-mantle` endpoint), whose ids carry an `anthropic.` prefix. |
| `coworker.model.effort` | `"low"` or `"medium"` or `"high"` or `"xhigh"` or `"max"` | `"medium"` | How hard the model thinks on each request. |
| `coworker.model.maxTokens` | integer, 1024 to 128000 | `16000` | The longest reply one model request may write, thinking included. |
| `coworker.model.pricing` | object |  | What the model costs, in US dollars per million tokens, from the provider's price list. The spend cap counts turns at these prices. |
| `coworker.model.pricing.inputPerMTok` | number, at least 0 |  |  |
| `coworker.model.pricing.outputPerMTok` | number, at least 0 |  |  |
| `coworker.model.pricing.cacheWritePerMTok` | number, at least 0 |  |  |
| `coworker.model.pricing.cacheReadPerMTok` | number, at least 0 |  |  |
| `coworker.monthlyCapUsd` | number | `100` | The most the coworker's model calls may cost in a calendar month (UTC), in US dollars. Past it, new turns are refused with a notice. |
| `coworker.alertChannel` | string matching `^[CG][A-Z0-9]{2,}$` |  | The Slack channel id the coworker posts its spend alerts to, when the month's spend reaches 75% and 90% of monthlyCapUsd, its weekly spend summary, each Monday at 09:00 UTC, and each time an admin pauses or resumes it. The summary is skipped while a deploy's `restore:` pause holds (docs/coworker-restore.md says when a deploy sets one), and only the skip is logged; a person's pause doesn't stop it. The summary names the top channels and people, so pick a channel only admins are in. Invite the coworker's bot to the channel. Unset, the alerts, the summary (unless skipped) and the pauses are only logged. |
| `coworker.admins` | list of string matching `^[UW][A-Z0-9]{2,}$` | `[]` | Slack user ids of the coworker's admins. `/coworker spend` shows them the month's spend by channel and by person; anyone else sees only the month's total against monthlyCapUsd. `/coworker spend csv` sends an admin the month's turns as a CSV by DM, which needs the Slack app's `im:write` and `files:write` scopes. `/coworker pause` stops the coworker starting any new turn, everywhere, until an admin runs `/coworker resume`; only admins may use either. The coworker answers in a channel only once an admin runs `/coworker on` there, until one runs `/coworker off`; DMs always work. In a channel the coworker was asked in while it was private and on (outside a global pause) and that was later made public, it stops answering until an admin runs `/coworker allow` there; `/coworker allow` also forgets that the channel was private, so it won't pause when made public, before or after, until the coworker is asked there while it's private and on again. Only admins may sign in to the admin page at the stack's AdminPageUrl output, with Slack, which shows the month's spend and has the same pause switch; it needs the Slack app's `slack.clientId` and `slack.clientSecret` in the chat secret, and AdminRedirectUrl added to the app's OAuth redirect URLs. |
| `coworker.auditRetentionDays` | integer, 1 to 36500 | `90` | How long the tool gateway's audit log keeps each tool call, in days: who called which tool and when, never the values. A daily job deletes older rows, and runs whose token has expired. See docs/coworker-privacy.md for everything the coworker keeps. |
| `coworker.caps` | object | `{"maxToolCalls":20,"maxTokens":400000,"maxSeconds":120,"maxCostUsd":1}` | Limits on one turn: tool calls, tokens across its model requests, seconds from its start, and its cost in US dollars. A turn that reaches one stops and says so. |
| `coworker.caps.maxToolCalls` | integer, 0 to 200 | `20` |  |
| `coworker.caps.maxTokens` | integer, 1000 to 10000000 | `400000` |  |
| `coworker.caps.maxSeconds` | integer, 10 to 840 | `120` |  |
| `coworker.caps.maxCostUsd` | number | `1` |  |
| `coworker.sources` | list of object | `[]` | The team's tool sources, each an MCP server. Each source's token goes in the coworker's chat secret, under `sources.<name>`. |
| `coworker.sources[].name` (required) | `"github"` or `"linear"` or `"sentry"` |  |  |
| `coworker.sources[].url` (required) | string |  | The source's MCP endpoint. |
| `coworker.allowedTools` | list of string matching `^[a-z]+__[\w.-]{1,128}$` | `[]` | The tools a turn may call, as `<source>__<tool>`, such as `github__get_issue`. Only read-only tools run, whatever is listed. |
| `coworker.linkHosts` | list of string matching `^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$` | `[]` | Hosts a reply may link to, such as `github.com`. Other links go out as text. |
| `coworker.restoreFromSnapshot` | string |  | Restore the coworker's database from this manual RDS DB snapshot (NIC-1665): its identifier (a letter, then letters, digits and single hyphens, not ending in one) or ARN, never an automated `rds:` backup's, which must be copied first. The next deploy builds a new database from it, pauses it until an admin runs `/coworker resume`, and moves every function to it, then deletes the current one, keeping a final snapshot of it; with the current one's deletion protection on, it is left running outside the stack instead. Keep the key exactly as written, and keep the snapshot it names: changing the text, even its case, restores again, and removing it replaces the database with an empty one, so after a restore the deploy refuses either unless `replaceRestoredDatabase` confirms it. While it is set, or when a rollback goes back to a deploy that had it set, a deploy can pause the coworker the same way: when the migrations step is created (as after the stack was deleted) or the database endpoint it is given changes (as when the database is replaced). A deleted stack or a replaced database is rebuilt from the snapshot, back to the restore time's rows; a rollback can instead pause the earlier, live database, rows intact. It keeps a pause the database already has and posts nothing to the alert channel. See docs/coworker-restore.md. |
| `coworker.replaceRestoredDatabase` | string |  | Confirm replacing a database restored from a snapshot (NIC-1730): the text `restoreFromSnapshot` held when the stack's current database was restored, exactly as written. After a restore, a deploy that removes `restoreFromSnapshot` or changes it, even its case, would replace the restored database, losing every row written since; it fails before building a new database unless this names the snapshot being replaced, and always while the stack holds more than one restored database. Set it only to restore again from another snapshot or to start over empty, and remove it once that deploy has gone through. See docs/coworker-restore.md. |
| `logRetentionDays` | integer, 1 to 3653 |  | CloudWatch Logs retention in days for stacks in this environment (7 on lean and 30 on standard/cloud by default). Must match a CloudWatch Logs RetentionDays value. |

Each harness accepts only some `auth` methods: `claude-code` takes `oauth-token`, `api-key`, `bedrock` and `vertex`; `codex` takes `chatgpt-login`, `access-token` and `api-key`; `grok-build` takes `api-key` and `service-account`; `agent-sdk` takes `api-key`, `bedrock` and `vertex`. See [Providers and auth](credentials.md).

A provider's `models`, `effort` and `thinkingTokens` are also [runtime settings](commands.md#runtime-settings-lgtmoose-settings): an org owner can change each tier's from the dashboard or `lgtmoose settings`, as `providers.<id>.<field>.<tier>`, and the next batch uses it. The rest of a provider stays in this file, because a deploy builds from it: which providers there are, their `harness`, `auth`, `credentials`, `vertex` and `concurrency` make the sandbox task definitions, their IAM, the egress allowlist and the credential leases. A Bedrock or Vertex provider's `models` stay here too: its task role may invoke only the pinned Bedrock models, and its tasks get the pins as `ANTHROPIC_DEFAULT_*_MODEL`. The deprecated `personalCredentials.models` is `providers.claude-personal.models`.

`access`, `commandAliases` and `batchStaggerSeconds` are runtime settings too (NIC-1470), checked with this file's schema and rules. `roles` isn't: which provider each role starts on is built into the review workflow at deploy.

## `.lgtmoose.yaml`: per repository

Optional, at the repository's root. It's read from the PR's base branch, never from the PR itself, so a PR can't change how it's reviewed. A missing or empty file gives the defaults.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `rulepacks` | list of string | `["generic"]` | Rule packs to review with: built-in or private pack ids, and ./rules/&lt;name&gt;.md or ./rules/*.md from this repository. generic and security are always on. |
| `conventions` | list of string | `["CLAUDE.md","AGENTS.md",".github/copilot-instructions.md",".cursor/rules/*.mdc"]` | Files of team conventions the reviewer reads, as globs. |
| `tiers` | map of string matching `^[1-7]$` to list of string | `{}` | Risk tiers, most important first: keys 1 to 7, each a list of globs. Files are reviewed in tier order; tests go last. |
| `skip` | list of string | `[]` | Globs never to review, on top of the defaults (lockfiles, build output, vendored, generated and binary files). Generated files are found by name, by a generated header (in the base and the head), by linguist-generated in the base commit's .gitattributes, and as a file a script in a package.json of the base commit writes (--output, --outfile, --out-file, or -o for curl, wget, openapi-typescript, protoc, compilers and quicktype). A folder a script writes into isn't skipped that way: list it here, or mark it linguist-generated. They win over include. |
| `include` | list of string | `[]` | Globs to review even though a default skip matches them. skip still wins, and binaries are always skipped. |
| `registries` | list of string matching `^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$` | `[]` | Extra package hosts to trust in lockfiles, such as a private registry. |
| `gate` | object | `{}` | How a review's decision is posted. |
| `gate.check_run` | `"required"` or `"optional"` or `"off"` | `"required"` | The LGTMoose check run, in progress while a review runs. required: it fails on open blocking findings. optional: failing and held results are posted as neutral. off: no check run. |
| `gate.approve` | boolean | `true` | false: a clean review posts COMMENT instead of APPROVE. |
| `gate.nit_cap` | integer, 0 to 100 | `10` | Most nits posted in one review. The rest are counted in the summary. |
| `injection` | object | `{}` | The prompt-injection detector. |
| `injection.allow` | list of string | `[]` | Globs whose added lines the prompt-injection detector doesn't scan, such as its own tests. Keep them narrow. |
| `review` | object | `{}` | When reviews run: on every push, or only when a label, a command or a trusted agent says the PR is ready. |
| `review.trigger` | `"auto"` or `"label"` or `"command"` | `"auto"` | When a PR is reviewed. auto: when it's opened, marked ready or pushed to. label: only while it carries review.label. command: only on @lgtmoose review. |
| `review.on_push` | `"auto"` or `"manual"` | `"auto"` | After a PR's first review. auto: each push is reviewed again. manual: only the label (being added again) or @lgtmoose review reviews it again. |
| `review.label` | string | `"lgtmoose:review"` | The label that starts a review with trigger: label. |
| `review.label_once` | boolean | `false` | With trigger: label, remove the label when its review starts, so the author adds it again for the next round. |
| `review.trusted_bots` | list of string matching `^[A-Za-z0-9][A-Za-z0-9-]*\[bot\]$` | `[]` | Bot logins, such as claude[bot], whose review.label or @lgtmoose review starts a review. They can do nothing else. |
| `review.wait_for_checks` | any | `"off"` | Wait for CI before a review starts. off: don't wait. required: the base branch's required status checks. A list: the check runs or commit statuses with these names. LGTMoose's own check is never waited for. |
| `review.wait_timeout_minutes` | integer, 5 to 1440 | `60` | With wait_for_checks: how long to wait for checks that haven't finished before reviewing anyway. A failed check holds the review until it passes; this doesn't. |
| `review.auto_pause_after` | integer, 1 to 50 |  | After this many automatic reviews of a pull request, later pushes wait. Unset never pauses. @lgtmoose review, full review and resume start the count over. |
| `review.full_before_approval_lines` | integer, 0 to 1000000 | `400` | A PR that changes at least this many lines (additions plus deletions, as GitHub counts them) is large: it is approved only after a full review (its first review, or full review) of its head. A run that would otherwise approve it comments instead and says to comment @lgtmoose full review. 0 turns this off. |
| `review.related_code` | boolean | `true` | On an incremental review, also re-read the functions in the reviewed files that the changed lines call or that call the changed functions, found by name. At most 20 functions and 400 lines a run. false: only the changed lines, as before. |
| `decline` | object | `{}` | Who may decline findings that hold the merge. |
| `decline.blocking_by` | list of string matching `^(?!-)(?!.*--)(?!.*-$)[A-Za-z0-9-]{1,39}$` | `[]` | GitHub logins that may decline a blocking finding on their own pull request. Read at the tip of the default branch, and only for pull requests based on it. Protected categories (authz, tenant_scoping, money, secrets) and prompt_injection findings still need someone else. |
| `checks` | list of object | `[]` | Pass/fail questions about the whole pull request. Each has a name, an instruction and a mode: off, warning or error. Read from the base branch. At most 20. An error that fails or is inconclusive blocks the merge; a warning that fails or is inconclusive is a should-fix. Inconclusive is never a pass. |
| `checks[].name` (required) | string matching `^[a-z][a-z0-9-]{0,39}$` |  | The check's name: lowercase, cited by @lgtmoose override. |
| `checks[].instruction` (required) | string |  | The question the check asks about the whole pull request, such as whether a migration has a rollback. |
| `checks[].mode` (required) | `"off"` or `"warning"` or `"error"` |  | off: don't run it. warning: a failure is a should-fix. error: a failure blocks the merge. Inconclusive is never a pass. |
| `labels` | object | `{}` | The three status labels LGTMoose keeps on a PR: pending, changes and approved. |
| `labels.pending` | string | `"Ready for Review"` | Set when no blocking finding is open but the review doesn't approve: should-fix findings are open, it was incomplete, or it flagged a prompt-injection attempt. |
| `labels.changes` | string | `"Requires Changes"` | Set when blocking findings are open: the review requests changes. |
| `labels.approved` | string | `"Approved"` | Set when no blocking or should-fix finding is open, also with gate.approve: false. On a large PR (review.full_before_approval_lines) whose head no full review has read, the pending label is set instead, with gate.approve: false too. |
| `verify_plan` | object | `{}` | A suggested verification plan in the summary. |
| `verify_plan.enabled` | boolean | `false` | true: the summary has a How to verify section, three to eight scenarios with steps and the expected result, each marked as covered by an existing test or manual. Made once per head commit on the fast tier. Advice only: it never changes the decision. |
| `walkthrough` | object | `{}` | A walkthrough of the pull request in a full review's summary. |
| `walkthrough.enabled` | boolean | `true` | true: a full review's summary has a walkthrough: two sentences on what the pull request does and a table of its changes by area, written on the fast tier from the title, the description and the file list. Incremental reviews have none. Advice only: it never changes the decision. |
| `verify` | object |  | Verify runs: how @lgtmoose verify starts this repository's app in an isolated runner. Read from branch tips only: the base branch's block sets a run up, and the default branch's must list the base branch. Needs the deployment to list the repository. Left out: off. See docs/verify.md. |
| `verify.start` | list of string matching `\S`, at least 1 |  | Commands that build and start the app, in order, each not blank. They run with /bin/sh in the base image that image names. |
| `verify.image` | string matching `^[a-z][a-z0-9-]{0,31}$` |  | The base image the start commands run in: the name of one of the deployment's verify.images, such as node24. |
| `verify.ready` | one of the forms below |  | How the runner knows the app is up: { url: &lt;health URL&gt; } or { port: &lt;number&gt; }, one of the two. |
| `verify.ready.url` | string matching `^https?:\/\/\S+$` |  | One form of ready: a health URL that answers 2xx once the app is up, such as http://localhost:3000/health. http or https. Its host must be localhost, 127.0.0.1, [::1] or one of verify.hosts: checked when .lgtmoose.yaml is read, not by this JSON Schema. |
| `verify.ready.port` | integer, 1 to 65535 |  | The other form of ready: a port that accepts connections once the app is up. |
| `verify.timeout_minutes` | integer, 1 to 60 | `10` | How long the app may take to start and pass its ready check before the run is blocked. |
| `verify.environment` | string matching `^[a-z][a-z0-9-]{0,39}$` |  | The named environment the run gets, stored by lgtmoose verify env set. A name, never a value. Test or staging credentials only. |
| `verify.hosts` | list of string matching `^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$` | `[]` | Egress hosts the app needs. Each must also be approved in the deployment's verify.hosts. Exact hostnames; GitHub's are refused. |
| `verify.branches` | list of string matching `^[^\s~^:?*[\\]+$`, at least 1 |  | Base branches whose pull requests may start a verify run, such as [main]. |
| `verify.blocking` | boolean | `false` | true: a failed verify run blocks the merge. Off by default: results are advice. |
| `learnings` | object | `{}` | The monthly PR that writes this repository's learnings into the repository. |
| `learnings.sync` | object | `{}` | The monthly learnings sync PR. |
| `learnings.sync.enabled` | boolean | `false` | true: once a month LGTMoose opens or updates a PR from the lgtmoose/learnings-sync branch that writes this repository's active learnings to .lgtmoose/learnings.md. Removing one of the repository's learnings from the file in that PR retires it when the PR merges. Needs the App to have Contents: write and Pull requests: write. |
| `budgets` | object | `{}` | Spend caps for this repository. They can only lower the deployment's caps, never raise them. |
| `budgets.per_pull_request` | object | `{}` | Caps per PR per UTC day. |
| `budgets.per_pull_request.runs_per_day` | integer, 1 to 1000 |  | Most review runs that call a model, per PR per UTC day. |
| `budgets.per_pull_request.cost_per_day_usd` | number, 0 to 1000000 |  | Most estimated model cost per PR per UTC day, in USD. |
| `budgets.monthly_usd` | number, 0 to 1000000 |  | Most estimated model cost for this repository per UTC calendar month, in USD. |
