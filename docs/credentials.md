# Provider credentials

Store and manage model provider credentials in AWS Secrets Manager with `lgtmoose auth`, including Bedrock, Vertex AI, API keys, and personal tokens.

`lgtmoose auth` stores each model provider's credential in AWS Secrets Manager, in the region from `lgtmoose.config.ts`. Values are read without echo, and are never printed, logged or saved to disk. The one exception is `auth codex`, which needs a temporary `CODEX_HOME` for `codex login`. That directory is private (mode 0700) and is deleted as soon as `codex login` finishes, before the upload, whether it worked, failed or was stopped with Ctrl+C.

| Command                               | Harness / auth                                | What it does                                                                                   |
| ------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `auth claude`                         | `claude-code` / `oauth-token`                 | Runs `claude setup-token`, then asks you to paste the token                                    |
| `auth codex`                          | `codex` / `chatgpt-login`                     | Runs `codex login` and uploads its `auth.json`                                                 |
| `auth codex --access-token`           | `codex` / `access-token`                      | Asks for a Codex access token                                                                  |
| `auth grok-build`                     | `grok-build` / `api-key` or `service-account` | Asks for a Grok Build API key                                                                  |
| `auth api-key --provider anthropic`   | `claude-code` or `agent-sdk` / `api-key`      | Asks for an Anthropic API key                                                                  |
| `auth api-key --provider openai`      | `codex` / `api-key`                           | Asks for an OpenAI API key                                                                     |
| `auth vertex <key-file>`              | `claude-code` or `agent-sdk` / `vertex`       | Uploads a Google Cloud service-account key (JSON)                                              |
| `auth bedrock`                        | any / `bedrock`                               | Checks Anthropic model access in the region. Stores nothing                                    |
| `auth list`                           |                                               | Shows which providers have a credential, and stray secrets                                     |
| `auth remove <id>`                    |                                               | Schedules the credential for deletion, recoverable for 7 days                                  |
| `auth claude --mine`                  | `claude-code` / `oauth-token`, your own       | Stores your own Claude token, for the PRs you open (below)                                     |
| `auth remove --mine`                  |                                               | Stops LGTMoose using your own Claude token (a tombstone), then deletes its secret after 7 days |
| `auth list`, `order`, `rename --mine` |                                               | Lists, orders and renames [several accounts](#several-accounts-for-one-provider) of your own   |

`auth linear` stores a Linear API key for [ticket coverage](tickets.md), not a model credential. It goes in `lgtmoose/tickets/linear`, and only the control task can read it.

Each command stores the credential for the provider in `lgtmoose.config.ts` that uses its harness and auth method. When more than one provider fits, pick one with `--id <id>`.

Before storing a plan credential, auth shows a warning about vendor terms and asks you to confirm. Plan credentials are `oauth-token`, `chatgpt-login`, a Codex `access-token` (it belongs to a ChatGPT plan) and a Grok Build user `api-key` (it bills to that user's Grok Build plan). A Grok Build `service-account` key belongs to the team, so it gets no warning. `--accept-vendor-terms` answers yes. [Providers](providers.md) has what each vendor's terms say, with sources, and the recommended credential per vendor.

`auth bedrock` checks the model each Bedrock provider uses for each tier: its `models`, or the harness default. The command fails if a tier can't run.

- A bare model id must be callable on demand.
- A cross-region profile id (`us.`, `eu.`, `global.` and so on) must be one of the inference profiles Bedrock lists for the region.
- A context-window suffix such as `:200k` is checked as its base model.
- A pinned legacy model is checked too, and flagged.
- A Claude Code family alias (`haiku`, `sonnet`, `opus`, `opusplan`, with or without a modifier such as `[1m]`) isn't checked. Claude Code picks the model at runtime, so the output lists the family's usable models as a hint; pin a model id in `models` to have it checked. The command fails only when a family has no usable model at all. `opusplan` needs both Opus and Sonnet.
- Anything that isn't a Bedrock model id fails, such as an Anthropic API id like `claude-sonnet-4-5-20250929`.
- `default` and ARNs are reported as not checked.

The list of models shows the ids to pin for each one: the bare id when it can be called on demand, otherwise the inference profiles Bedrock lists for it in the region. A model with neither can't be called here, so it's listed as blocked. Without `bedrock:ListInferenceProfiles`, profile ids are reported as not checked, while on-demand ids are still checked.

Each blocked tier prints Bedrock's own problems, such as "model access not granted" or "not offered in this region". When a model isn't offered in the region, or has no way to be called there, that is the only problem shown, since access wouldn't help. After the notes, "To fix" lists each problem's one fix once: request model access, wait for a pending agreement, pick another region, fix the id in `<provider>.models.<tier>`, or grant `bedrock:ListInferenceProfiles`.

Access is checked for the whole account (region, model access, agreement), which also covers the sandbox task role. Your own IAM permission to call a model is shown only as a note. An account-wide error, such as access denied or throttling, fails the command.

## Bedrock with AWS credits

This is the default setup path: the models run on Amazon Bedrock in the account LGTMoose is deployed to, so AWS credits pay for them and no secret is stored.

1. In the Bedrock console for the region in `lgtmoose.config.ts`, request access to the Anthropic models.
2. Add a provider with `auth: "bedrock"` and the `claude-code` or `agent-sdk` harness. Pin `models.fast`, `models.standard` and `models.deep` to the ids `auth bedrock` lists: a bare model id that can be called on demand, or a cross-region inference profile (`us.`, `eu.`, `apac.`, `global.`).
3. Run `pnpm lgtmoose auth bedrock`, then `pnpm lgtmoose deploy`.

What the deploy sets up for a Bedrock provider:

- **Environment.** Sandbox tasks get `CLAUDE_CODE_USE_BEDROCK=1` and `AWS_REGION`. Credentials come from the ECS task role, through the AWS SDK's default chain. Each pinned tier is passed as `ANTHROPIC_DEFAULT_HAIKU_MODEL` (fast), `ANTHROPIC_DEFAULT_SONNET_MODEL` (standard) and `ANTHROPIC_DEFAULT_OPUS_MODEL` (deep), so the aliases Claude Code uses on its own, such as the Haiku model for background tasks, resolve to the same pinned models. See [Claude Code on Amazon Bedrock](https://code.claude.com/docs/en/amazon-bedrock).
- **IAM.** Only the sandbox task role can call a model, and only when a Bedrock provider is configured. The health check's role may only describe the pinned models ([Model checks](#model-checks)):
  - `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream`. With all three tiers pinned to Anthropic ids, these are allowed on exactly those foundation models (in any region, since a cross-region profile routes to several) and their inference profiles in the account. When a tier still uses an alias, Claude Code picks the model at runtime, so they're allowed on every `anthropic.*` foundation model and Anthropic inference profile, and never on other vendors' models.
  - `bedrock:ListInferenceProfiles` and `bedrock:GetInferenceProfile`, which Claude Code uses to find the profile for a model.
- **Egress.** The proxy lets sandbox tasks reach `bedrock-runtime.<region>.amazonaws.com` (model calls) and `bedrock.<region>.amazonaws.com` (profile lookups).

Change a pinned model when no reviews are running. The deploy takes the old model's permission away before new batches use the new one, so a batch already running on the old model, or started on it during the deploy, can get `AccessDenied` from Bedrock. When Claude Code reports that as HTTP 403, it counts as a refused credential: the batch isn't tried again on the same provider, but goes to the next one in `providers`. With none left it fails, and the review is incomplete: comment `@lgtmoose full review` once the deploy is done.

## Vertex AI

For Claude on Google Cloud Vertex AI, add a provider with `auth: "vertex"` and the `claude-code` or `agent-sdk` harness:

```ts
{
  id: "vertex",
  harness: "claude-code",
  auth: "vertex",
  vertex: { region: "global", projectId: "acme-reviews" },
  models: { fast: "claude-haiku-4-5@20251001", standard: "claude-sonnet-4-6", deep: "claude-opus-4-8" },
}
```

- `vertex.region` is `CLOUD_ML_REGION`: `global` (the default), a multi-region (`us`, `eu`) or a region such as `us-east5`. `vertex.projectId` is `ANTHROPIC_VERTEX_PROJECT_ID`; left out, the key's `project_id` is used.
- Create a service account with the Vertex AI User role (`roles/aiplatform.user`) in the project, enable the Claude models in Model Garden, and download a JSON key for the account. Then run `pnpm lgtmoose auth vertex path/to/key.json`. It checks the file is a service-account key and stores it; the file isn't changed or deleted.
- At run time the sandbox writes the key to `google-credentials.json` in the run's temporary home, with mode 0600, and points `GOOGLE_APPLICATION_CREDENTIALS` at it. The home, key included, is deleted when the run ends. The key's JSON and its private key are redacted from transcripts and errors, and a review that contains either is refused.
- Pinned tiers are passed as `ANTHROPIC_DEFAULT_*_MODEL`, as for Bedrock. See [Claude Code on Google Vertex AI](https://code.claude.com/docs/en/google-vertex-ai).
- Egress allows the Vertex endpoint for the region (`aiplatform.googleapis.com` for `global`, `aiplatform.us.rep.googleapis.com` or `aiplatform.eu.rep.googleapis.com` for a multi-region, `<region>-aiplatform.googleapis.com` otherwise) and `oauth2.googleapis.com`, where the key is exchanged for an access token.

## The agent-sdk harness

`harness: "agent-sdk"` runs the review through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) in the sandbox process, instead of running `claude -p`. It takes `api-key`, `bedrock` and `vertex` auth. Claude subscription tokens (`oauth-token`) aren't allowed for products built on the Agent SDK, so it refuses them.

It keeps the `claude-code` harness's policy: the same read-only tools (Read, Grep, Glob, and Bash limited to plain git reads), no settings files, CLAUDE.md files, MCP servers or slash commands from the checkout, and the same hardening variables. On top of that:

- Bash commands are also checked in the SDK process by a `PreToolUse` hook, so the git read guard doesn't depend on a hook script alone.
- The review rules and rule packs (`system`) are appended to Claude Code's own system prompt, the one `claude -p` uses. Per-run sections such as the working directory and git status move to the first user message, so the system prompt is the same on every run and is read from the prompt cache.
- The answer is checked against the schema, with one repair turn in the same session, and limits are reported to the fallback chain as `rate_limit`, `plan_limit` and `auth` failures, as the other harnesses do. A review answer that touched none of the batch's changed files gets one retry turn that names them, then fails as `shallow`, as with `claude-code` ([Architecture](architecture.md#providers-tiers-and-fallback)).

The SDK version (`@anthropic-ai/claude-agent-sdk` in `packages/harness`) tracks the Claude Code version the sandbox image installs, and the harness runs that installed `claude` binary.

## The credential broker

The broker controls how review runs use the stored credentials. It runs as two Lambdas, and it never puts a credential in a log.

- **One credential per task.** Each provider has its own sandbox task definition, and that task definition carries only that provider's secret, `LGTMOOSE_PROVIDER_CREDENTIAL`.
  - The ECS execution role reads the secret to start the task.
  - The task's own role can't read any secret.
  - The task has no GitHub token.
  - Only the credential's variables reach the CLI, never the rest of the task's environment.
- **Leases.** Before each sandbox task starts, its batch takes a lease on the reviewer's credential, and it gives the lease back after the task, whether the task worked or not.
  - A credential has a fixed number of slots. Leases count across every review that runs at once.
  - When every slot is in use, the batch waits and asks again, for about three hours: every 20 seconds at first, then up to every 2 minutes. Under docker compose, it asks every 20 to 25 seconds throughout. A batch that never gets a slot fails, and its review is incomplete.
  - A lease ends early when its review was stopped (a newer push, say). Under docker compose, that's once the runner has ended the review's sandbox, or four minutes after the stop at most. If a lease is never given back, it expires after 45 minutes.
- **Concurrency.** A provider's `concurrency` in `lgtmoose.config.ts` sets how many slots it has. The defaults:

  | Credential                                                                                  | Slots     |
  | ------------------------------------------------------------------------------------------- | --------- |
  | ChatGPT sign-in (`chatgpt-login`)                                                           | 1, always |
  | Other plan credentials (`oauth-token`, a Codex `access-token`, a Grok Build user `api-key`) | 2         |
  | API keys and service accounts                                                               | 16        |

  Lower it for a plan that objects to parallel use:

  ```ts
  { id: "claude", harness: "claude-code", auth: "oauth-token", concurrency: 1 }
  ```

- **Refreshed tokens.** Codex refreshes a ChatGPT sign-in's tokens during a run, and the refresh retires the old refresh token. That is why a sign-in has one slot. The sandbox hands the new `auth.json` to a presigned URL for its batch within about a second of Codex writing it, so on AWS a review stopped after that (by a newer push, say) doesn't lose it: the next review to take the slot stores it. Under docker compose, the file leaves the container only once it has stopped, so a stopped review keeps its slot until its runner has ended the sandbox and stored the refresh, for four minutes at most. A refresh is lost there only when copying it out fails, the file wasn't fully written yet, ending the sandbox takes longer than that, or the review broke off on an error while another of its sandboxes still ran. A PR author's own sign-in gets its own object for each personal provider, under `credentials/refresh/` rather than `runs/`, so a shared provider's release on the same batch never reads it and the control task can't. When the batch gives its lease back, the broker stores the new `auth.json` as a new version of the secret, but only if all of these hold:
  - the batch still holds its lease;
  - the secret hasn't changed since the task started, so a newer `lgtmoose auth codex` isn't overwritten;
  - the new file is an `auth.json`, and it and the stored one have the same non-empty `tokens.account_id`.

  A sign-in stored without an account ID gets no refresh write-back. Codex's own `auth.json` type makes `account_id` optional, so this can happen. Its refreshed tokens are refused, the credential alarm fires, and runs keep using the stored tokens until their refresh token stops working. Run `lgtmoose auth codex` again to store a sign-in that has one.

  The handed-back object is deleted either way. The broker can read and write the value of a ChatGPT sign-in's secret only. For every other credential it can only describe the secret.

- **Audit log.** The broker's log group records every lease taken, taken over and given back, and every refresh stored or refused. Each entry has the run, the batch, the slot and the secret's version ID, never a value. The log is kept for 3 months on the `lean` profile and a year on `standard`, and it is kept when the stack is deleted.
- **Health and alarms.** Each stored credential has an alarm, `CredentialAlarm-<id>`, on the `LGTMoose` `CredentialProblem` metric for that provider. Two things set the metric to 1:
  - A check every 6 hours. It describes each provider's secret without reading it, and flags a secret that is missing, scheduled for deletion or has no current version. It also flags a Claude `oauth-token` stored 330 days ago or more, since `claude setup-token` tokens last a year.
  - A review run that the vendor refused for auth, which is how an expired or revoked token shows up.
  - A ChatGPT sign-in's refreshed tokens that couldn't be stored and were dropped. The refresh token in the stored sign-in may then be spent, so reviews on it can fail until you sign in again.

  The alarm clears once a check finds nothing wrong. The check only describes the secret, so it clears a run's flag (a refusal or a dropped refresh) at its next run, within 6 hours, even if nothing was fixed: look for `refreshed credential not stored` in the credential broker's log. The fix is usually `lgtmoose auth` for that provider.

A Bedrock provider has no stored credential. It has no lease, no slots and no credential alarm. Its models have their own alarm (see below).

## Personal providers

A personal provider runs each pull request on its author's own credential: their Claude plan or Anthropic API key, their ChatGPT sign-in, Codex access token or OpenAI API key, or their Grok Build API key. Mark a provider personal with `credentials: "personal"`, and list in `auth` every method a person may store for it:

```ts
providers: [
  { id: "bedrock", harness: "claude-code", auth: "bedrock" },
  { id: "claude", harness: "claude-code", credentials: "personal", auth: ["oauth-token", "api-key"] },
  { id: "codex", harness: "codex", credentials: "personal", auth: ["chatgpt-login", "access-token", "api-key"] },
  { id: "grok", harness: "grok-build", credentials: "personal", auth: "api-key" },
],
```

| Harness       | Auth methods a person may store            | What they store                                                                         |
| ------------- | ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `claude-code` | `oauth-token`, `api-key`                   | A `claude setup-token` token, or an Anthropic API key                                   |
| `codex`       | `chatgpt-login`, `access-token`, `api-key` | Codex's `auth.json` after a ChatGPT sign-in, a Codex access token, or an OpenAI API key |
| `grok-build`  | `api-key`                                  | A Grok Build user API key                                                               |

Bedrock, Vertex AI and Grok Build service accounts are shared only: a personal provider can't use them.

- A personal provider has no deployment secret. Each person stores their own, as `lgtmoose/person/<user id>/<provider id>`, with `lgtmoose auth claude --mine`, `codex --mine`, `grok-build --mine` or `api-key --mine --provider anthropic|openai`. Add `--id <provider id>` when more than one personal provider uses that method. `lgtmoose auth list --mine` shows what you've stored; `lgtmoose auth remove --mine` removes all of yours, or one with `--id`.
- `concurrency` is how many sandbox tasks one person's credential runs at once, across reviews: 2 by default. A ChatGPT sign-in always runs one at a time, since each run may refresh it; the broker writes the refreshed `auth.json` back to the person's own secret.
- `models`, `thinkingTokens` and `effort` work as for a shared provider.
- A batch tries its author's personal providers, the one `roles.reviewer` names first, then the rest in config order, then the shared providers. It tries only the ones its author has stored. What happens when an author has none stored, or theirs are limited, is the `access` policy: see [Access](access.md). By default an author with nothing stored isn't reviewed, and their pull request says how to add a credential; a bot's or a fork's pull request is skipped; and a batch whose author's credentials are all limited waits for a slot, then ends unreviewed rather than use the shared providers. Only `whenLimited: "shared"` falls back to them. To keep the workflow's history within its limit, a run's batches share a budget of events for personal credentials, and the cap covers the whole run: the review batches are planned first, and the verifier's batches get what they left. Every batch gets the author's personal chain first, up to 150 batches with one personal provider (75 with two, 50 with three); what's left lets the first few wait (with one personal provider, 6 of 8 batches, 6 of 20, 5 of 40). The others try each of the author's credentials once, without waiting, and end unreviewed, waiting on the author, when those are limited; batches past the cap end that way without trying. They never use the shared providers either. A run waits about one wait period at most, however its batches are scheduled: once one batch has waited out every round, the run's later batches still try each of the author's credentials, but end unreviewed, waiting on the author, when they're all limited again, rather than wait. The broker keeps that marker under `credentials/person-leases/waited/`, which the bucket expires after two days. Under `whenLimited: "shared"`, the others use the shared providers once tried, and batches past the cap use them alone.
- A deployment can have only personal providers. The access gate then runs everything on the PR author's credentials: reviews, replies and explains whoever asked, and the verifier, each on their deep-tier model for the verifier. A run whose author has nothing stored, a bot's and a fork's are turned away, and a batch whose author's credentials stay limited ends unreviewed, its findings unverified. Learning from review history (`lgtmoose learnings bootstrap`, or the dashboard's Learn from history page) reads merged PRs by anyone, so it has no author's credentials to run on: it's refused, and says so. See [Access](access.md#when-their-credentials-are-limited).
- Each personal provider adds a sandbox task definition of its own (no secret), and its hosts to the egress allowlist for every method in `auth`. Any personal provider adds the handoff KMS key and the KMS VPC endpoint.

### Several accounts for one provider

You can store up to 5 accounts of your own for one personal provider, such as two Claude plans. Reviews of the pull requests you open use them in your order: a batch takes the first that isn't resting after a limit, busy or refused, before it goes on to your next provider. Every account must be your own: never someone else's, or one you share.

```bash
pnpm lgtmoose auth claude --mine --id claude --account work   # add "work", or replace it
pnpm lgtmoose auth list --mine                                # your accounts, in order
pnpm lgtmoose auth order --mine --id claude work "Account 1"  # name every one, first to last
pnpm lgtmoose auth rename --mine --id claude --account work --name office
pnpm lgtmoose auth remove --mine --id claude --account office # or --all, for every one
```

- **Update the deployment first.** A version from before several accounts uses only the first account and ignores the others. If you go back to one, it does so again.
- **Without `--account`**, `auth <method> --mine` stores your first account, as before. It's called `Account 1` until you rename it. `auth remove --mine` with several accounts for a provider removes nothing, of any provider, and asks for `--account <name>` or `--all`.
- **A new account goes last.** An account keeps its number, and so its secret, whatever its place: `lgtmoose/person/<user id>/<provider id>` for the first, and the same with `/2` to `/5` for the others. A new account takes the lowest free number.
- **On AWS, a removed account counts toward the 5 until its secret is deleted**, after 7 days. With no number free, adding is refused, with the date the first one is. Replacing an account you have always works. The exception: once you've removed every account, storing one takes account 1 back at once.
- **Two adds at once** each get a number of their own, or are refused; neither replaces the other. The exception: when you've removed every account in the last 7 days, both take account 1 back, and the last one stored stands, perhaps under the other's name.
- **If you remove account 1**, reviews go on with the others. An older version then finds nothing stored for you.
- **A batch that hits a limit goes on to your next account at once**, but not in a large review. With one provider, a review of more than 75 batches with two accounts doesn't do this, nor one of more than 50 with three, 37 with four or 30 with five. Some of its batches can then end waiting on you while another account is idle. Later batches, and your next review, start on the idle one. The deprecated `personalCredentials.claude` never does this.
- **With more accounts, fewer batches wait for a limit to end** when every account is resting. In a review of 30 batches with one provider: 5 with one account, 2 with two, 1 with three, and none with four or five. The others end waiting on you.
- **Names** have up to 32 letters, digits, spaces and `_ . / = + - @`. They're for you alone: LGTMoose doesn't log them, or write them to its database or GitHub. They aren't secret, though: each is a tag on the secret, which anyone who can list the AWS account's secrets can read (see [Security](security.md)). A name that looks like a key is refused.
- **An order that's only partly written**, because AWS refused a change, still has every account in it. The command shows what it is now, and running it again finishes it.
- **The same account stored twice isn't detected.** It's listed twice, and both reach their limit together.
- **`auth list` doesn't show which accounts are resting.** The dashboard's [Contributors page](dashboard.md#contributors-and-your-own-credentials) does, on AWS. You can add, order, rename, replace and remove accounts there too.
- **A provider since taken out of the config**: `list`, `order`, `rename` and `remove` still take its `--id`.
- **An old Claude token** under `lgtmoose/person/<user id>` can't be renamed or moved in the order until [`lgtmoose migrate person-secrets`](#the-deprecated-personalcredentials) has run.
- **Under docker compose**, add `--secrets-dir deploy/compose/secrets/person` to each command. An account's name and place are files beside it, `….name` and `….order`. An add that was killed can leave a `….auth` file with no credential beside it: adding again is safe and takes the next number, and deleting the file frees the number.

### When the broker's AWS calls keep failing

The broker takes and gives back a person's lease with S3 and Secrets Manager calls. A failed call is retried: the release step runs up to 5 times. A few cases need two or more calls to fail in a row, or every retry to fail. They're accepted as they are, since each costs at most one extra try of a credential, a slot held for a while or an extra log line, never a review on the wrong credential or a credential handed to the wrong batch:

- **The release's last try is killed by the broker Lambda's 30-second timeout.** No error handler runs, so the workflow reads the release as `OutcomeUnknown`: the batch goes on as if the credential fell back, but not as limited, so this credential doesn't count toward its wait for a free slot (`whenLimited: "wait"` or `"next-personal"`). A cooldown an earlier try stored still applies, so the run's later batches skip the credential as usual. The lease frees itself: an earlier try handed it over or held it for a few minutes (below), and a try that reclaimed it holds it for a minute.
- **A release fails before it judges the batch's output and stores any cooldown due.** It keeps the slot for `PERSON_UNSETTLED_HOLD_MS` (4 minutes), past the rest of its retries, rather than hand it over at once: a slot is never handed over before its cooldown is on record, so its next taker never uses a credential that was just limited. If every retry fails, the slot is free after those 4 minutes, and a cooldown that was due isn't stored: a later batch may try the credential once more, be limited again, and store the cooldown then. The same goes for a task that failed: its batch is retried or falls back whatever it wrote, but a limit or refusal it wrote itself still cools the credential down. The batch's retry then finds the credential cooling down and doesn't run on it again: after a limit it waits or moves on as `whenLimited` says, and after an auth refusal a batch that never uses the shared providers can end waiting on its author, where it would otherwise end as failed. If that output can't be read, the lease is given back without a cooldown.
- **A lease can't record the version it was handed.** When a store lands between the broker describing a person's secret and reading it, the lease is rewritten with the version read. If that write throws and the lease can't be read back in three tries, it's left alone, since it can't tell whose lease the slot holds. The batch goes on without the credential, and the slot stays held until the lease runs out (`LEASE_TTL`, 45 minutes: the longest a sandbox task runs, 35 minutes, plus 10) or the run ends, whichever is first.
- **A shared provider's lease records the version described, not the version the task reads.** If an operator stores a new ChatGPT sign-in between the two, the task's refresh is refused at release as stale and dropped, without a flag: the sign-in stored since is the one in use. If that run spent the new sign-in's refresh token, its next run is refused for auth, which flags the provider's `CredentialProblem`, and the operator signs in again. It needs a store during the few seconds between taking the lease and the task starting.
- **An auth refusal is flagged on every try of the release that sees it.** A release that's retried flags the person's credential again on each try (`personal credential problem` in the broker log, and the `PersonalCredentialProblem` metric). The metric is a gauge set to 1, so a repeat changes nothing; the cost is one more log line per try, 5 at most. Flagging only the first try would lose the flag for good when that try is killed after storing its cooldown, and a revoked credential would then never be flagged.

### The deprecated `personalCredentials`

`personalCredentials: { claude: true }` still works, and behaves as before: it stands for a personal Claude provider with the id `claude-personal` (`LEGACY_PERSONAL_PROVIDER_ID`), `oauth-token` only, its `concurrency` and `models`, and an `access` policy that always falls back to the shared providers. A config can't have both: remove it when you mark a provider personal. Move to a provider with `credentials: "personal"` when you can. That changes what a limit does: `access.whenLimited` defaults to `"next-personal"`, which waits up to about 65 minutes for a limited personal credential and then leaves the batch unreviewed, waiting on the author, rather than falling back to the shared providers. Set `access: { whenLimited: "shared" }` to keep falling back at once.

Its tokens were stored as `lgtmoose/person/<user id>`. Reviews still read that name while the person has never had a `claude-personal` secret (once they store one, even one they then remove, the old token is never used again), but `lgtmoose migrate person-secrets` moves each one to `lgtmoose/person/<user id>/claude-personal`, keeping the login and the date it was first stored, then removes the old one the usual way. Someone who stored a new one since keeps theirs, or keeps none if they removed it. Removing a `claude-personal` token removes the old name too, and says so if that fails: run the removal again. Under docker compose, add `--secrets-dir deploy/compose/secrets/person`. It prints user IDs and counts, never a value, and can run at any time.

## PR authors' own Claude tokens

This section describes the deprecated `personalCredentials: { claude: true }`. Most of it holds for every personal provider (above): where they differ, the personal provider's way is noted.

Each contributor can store their own Claude token (from `claude setup-token`). The pull requests they open are then reviewed on their own Claude plan, not on the shared providers. A PR whose author has no token is reviewed on the providers as before, so Bedrock stays the default. It's off until you turn it on:

```ts
personalCredentials: { claude: true },
```

`personalCredentials.concurrency` (2 by default, as for other plan credentials; at most 4) is how many sandbox tasks one person's token runs at once, across reviews. `personalCredentials.models` pins a model per tier; tiers left out use Claude Code's aliases (`haiku`, `sonnet`, `opus`). Turning it on adds `api.anthropic.com` to the egress allowlist, a KMS key for sealing tokens, and a KMS VPC endpoint in the sandbox subnets (an endpoint costs about $7 a month per AZ, the key $1 a month). Run `lgtmoose deploy` after changing it.

### Storing your own token

```bash
pnpm lgtmoose auth claude --mine
```

- GitHub says who you are, from your GitHub token (`GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`), as for `lgtmoose findings`. You must be a person (not an App or a bot) and an active member of an org in `allowedOrgs`, or one of the user accounts listed there. The GitHub token is used for these calls and not kept.
- It shows a warning of its own for a personal token: what it's used for (only reviews of the pull requests you open, on your plan), what Anthropic's terms say about your plan, and how to remove it. It then runs `claude setup-token` (or, with `--paste`, takes a token you have) and asks you to paste the token.
- The token is stored as `lgtmoose/person/<your numeric GitHub user ID>/claude-personal` (before this release, `lgtmoose/person/<id>`, which is still read until `lgtmoose migrate person-secrets` moves it; a personal provider's is `lgtmoose/person/<id>/<provider id>`). The ID, not the login, since a login can be renamed. Its expiry (a year) counts from when that token was first stored: storing the same token again keeps the date, through a `lgtmoose:first-stored` tag with a 12-character fingerprint of the token (never the token; see [Security](security.md)). A new token starts it again. There is no option that names another person: the ID always comes from GitHub, for the token you ran it with. So nobody can store or remove someone else's token through LGTMoose. Whoever administers the AWS account (or the compose host) can still change any secret directly, as for every credential.
- `pnpm lgtmoose auth remove --mine` first overwrites the token with a tombstone (`PERSON_TOKEN_TOMBSTONE`, which every reader takes as no token), then schedules the secret for deletion, kept for 7 days. Storing a token before then restores the secret, which holds only the tombstone, and writes the new value: the old token never comes back. If the tombstone can't be written, nothing is deleted, and the command says so. Removing stops LGTMoose using the token at once, but doesn't erase it: the token's version loses `AWSPREVIOUS` (best-effort), and stays in the secret, readable by its version ID by whoever may read the secret, until the secret and every version are deleted after the 7 days. If you store a new token within those 7 days, the secret is kept, and the removed token's version stays in it, readable by version ID, though LGTMoose never uses it. Nor does it revoke the token with Anthropic: if it may have leaked, revoke it there too (claude.ai settings). If the tombstone lands but the deletion can't be scheduled, the token is no longer used, and the command says to run it again to schedule the deletion. Removing needs only GitHub to say who you are, not an org membership, so you can remove yours after leaving the org.

### Which batches use it

- A PR's batches use its author's token (`pull_request.user.id`) when one is stored and `personalCredentials.claude` is on.
- Bots, PRs from forks (including a deleted fork), and authors without a token use the provider chain as before. So does an author whose token is cooling down after a limit (below). With personal providers, the `access` policy decides instead: by default bots and forks are skipped, an author without a credential isn't reviewed, and one whose credentials are cooling down waits for them ([Access](access.md)).
- A person's token runs on the `claude-code` harness with `oauth-token` auth, whatever the providers use. The `agent-sdk` harness refuses OAuth tokens, so it never runs one.
- The review, the recheck and the ticket checks run on the author's token. So does a full review's walkthrough, once and without waiting, with what the run's other batches leave; without room it uses the shared providers, or, where the run waits on its author, it's left out. A reply judgement or an `@lgtmoose explain` does only when the PR's author asked for it: when someone else replies or asks, it runs on the provider chain, so their request never spends the author's plan. With personal providers they run on the author's credentials whoever asked ([Access](access.md#replies-and-explain)).

### Fallback

A plan limit, a rate limit or an auth refusal on the person's token moves the batch to the provider chain (the reviewer's provider, then the others, as configured), as does a run that leaves no usable output or a task that keeps failing. A batch that waits 5 minutes without a free slot on the person's token (asking every 30 seconds) also goes to the chain.

After a limit or a refusal, the token sits out at once: for a minute after a rate limit, an hour after a plan limit and ten minutes after an auth refusal (the harness's own cooldowns). A personal Claude provider's plan limit sits out until the reset its message states instead, plus 2 minutes, and at most a week: "You've hit your 5-hour limit · resets 11:50pm (UTC)" at 23:04 UTC sits out until 23:52 UTC. The reset is read in the forms the Claude Code harness reads: a clock time with an optional time zone (the next time it comes round; one that passed within the last hour, while the batch ran, gets the hour. A clock time carries no date, so a reset 23 to 24 hours ahead reads as one that just passed and gets the hour too: a weekly limit hit at 10:15 that resets at 9:45 the next day), "resets in 3h 20m", and Claude's epoch form. A clock time can have a date, such as "resets Nov 18, 10am (UTC)": it's read in this year or the next, whichever is still ahead. A date that passed, one that doesn't exist (Feb 30) and one with no time get the hour; one more than a week ahead gets the week. A personal Grok Build provider's plan limit does the same when its message says "It resets in 5 days" (or hours, or minutes). The broker records it beside the person's leases when it gives the lease back, so the run's later batches go straight to the chain without trying the token again. The post step also records it in `provider_cooldowns`, as `person:<id>` (a personal provider's as `person:<id>:<provider id>`, `personProviderCooldownKey`), where the dashboard shows it, with the default durations, except a personal Claude or Grok Build provider's plan limit, which it copies from the broker's record, so the Contributors page shows the reset the broker uses. The broker's own record is what later runs check, so they skip it until it's over or the credential is stored again.

**Using a credential again early.** Store it again (`pnpm lgtmoose auth claude --mine`, `auth codex --mine` or `auth grok-build --mine`, say, or on the Contributors page) after switching to another account, raising the plan, buying credits or a limit that was reset early: the wait was for the credential stored before, so the next batch tries the new one, even when it's the same token. A run still on the earlier one doesn't put the new one on hold when it reports its limit. For a ChatGPT sign-in, sign in again first: the same `auth.json` stored again doesn't end the wait. The Contributors page then leaves the old end out. A review that already ended waiting on its author needs a `review` command or a push.

### What's recorded

- **The broker log** records each lease on a person's token (`personal credential lease taken`, `… given back`) with the person's user ID, the run, the batch, the slot and the secret's version ID, never a value.
- **The run's record** (`provider_usage`) has one row per attempt at each batch. A person's credential has `person_id` set to their user ID and `provider_id` set to the personal provider's id (`claude-personal` for the deprecated config; `person` on rows recorded before personal providers); a provider has its id and no `person_id`. An attempt that moved on has `limit_hit` and `fell_back_to`, and for a person's token the reason (`rate_limit`, `plan_limit` or `auth`) in `details.personFallback`. `details` also has the batch, the attempt's place in the chain and the outcome. `pull_requests.author_id` holds each PR author's user ID. A record that can't be written is logged and never fails a batch.
- **The Usage page's provider usage and cooldowns** leave people's tokens out: their usage rows and their `person:<id>` cooldowns are for the contributors page (NIC-1231), which shows them only to org owners and the person.
- **The dashboard's runs page** names, after the deployment's providers, the personal providers whose batches ran on the PR author's own credential, as `claude-personal (author's)`, only to owners of the repository's org and to the author, matched by user ID. Everyone else who can read the repository sees `author's credential` in place of the ids, as everyone does for a row recorded before personal providers (`provider_id` `person`; beside named ones, owners and the author see it as `author's credential (provider not recorded)`). The runs API never sends the ids to a CLI token, and `lgtmoose runs` doesn't show providers. Since rows recorded before personal providers have `provider_id` `person`, a personal provider can't be called `person`; a shared one, whose rows have no `person_id`, can.
- **Spend.** A batch whose last attempt ran on its author's own token (reviewed there, or failed there with nothing after, such as a timeout) was paid for by the author's plan, so it's left out of the deployment's spend ledger and caps: when the post step settles the run, and when the reconciler settles a run post never reached (a superseded one, say). A batch that fell back counts at what the provider that took it reported, plus what the shared provider's attempts before it reported, such as a `shallow` answer. An attempt on the author's own token that fell back is left out, also when the shared provider's attempt after it left no output (that one counts at the default price), though `provider_usage` still records its tokens.

### Limits and health

- Each person's token has 2 lease slots by default (`personalCredentials.concurrency`).
- A refused token, a stored value that isn't a Claude token, or one stored 330 days ago or more is flagged for that person: the broker's log line `personal credential problem` with their user ID, and the `LGTMoose` `PersonalCredentialProblem` metric with `Person` and `Provider` dimensions. It doesn't touch any provider's `CredentialProblem`, so it never fires a provider's alarm. A value that doesn't match its auth method within 5 minutes of a change is taken for a store under way (the method is written first, then the value): that batch goes on without it, and nothing is flagged.

### How the token reaches its review

A provider's secret is built into its own task definition. That can't work per person, so a person's token takes another route, built so that it never appears in a task definition, in RunTask overrides, in DescribeTasks, in the state machine's state or history, in a log or a transcript. See [Security](security.md#pr-authors-own-tokens) for why this is safe.

1. Prepare (the control task) marks each batch that runs on the author's token with their user ID. It never reads a secret.
2. The broker Lambda takes a lease on the person's token. It skips a token that's cooling down, then describes `lgtmoose/person/<id>`; with none stored, the batch goes straight to the chain. Otherwise it reads the token and seals it with KMS (`Encrypt` under the deployment's handoff key, with the encryption context `{ run, batch, person, provider }`; the credential's auth method and value are sealed together, under a fresh AES key that KMS encrypts, so a ChatGPT sign-in's `auth.json` fits), and writes the ciphertext to `credentials/handoffs/<run>/<batch>-<provider id>`. It returns the lease, and nothing that opens the handoff. Anything that fails after the slot was taken gives the slot back.
3. The presign step adds a GET and a DELETE for that object to the batch's `urls.json`, valid for 15 minutes at most.
4. The person's sandbox task definition has no secret, and its RunTask overrides carry only the batch's URL. The sandbox reads the object, deletes it at once, and decrypts it with KMS using its own task role, the only role allowed to, under that batch's context. It passes the token to the Claude Code CLI as `CLAUDE_CODE_OAUTH_TOKEN`, only in the CLI's own environment. A personal provider's task does the same with its auth method's variable or file: an API key's variable, a Codex access token, or Codex's `auth.json` in its own home. Each personal provider has its own task definition, and its task opens only handoffs sealed for that provider.
5. When the lease is given back (whatever the task did), the broker deletes the object if anything is left, and taking over an expired or stopped lease deletes its holder's. The bucket expires anything under `credentials/handoffs/` after a day as a backstop.

### Under docker compose

Supported, through a subdirectory of the secrets directory of its own, `secrets/person/`. Only the runner mounts it: the dashboard (NIC-1231) never does, so under compose its token form isn't offered and people use the CLI below. The runner reads it from `LGTMOOSE_PERSON_SECRETS_DIR` (by default `<secrets dir>/person`; `compose.yaml` sets it). The token is the file `lgtmoose__person__<user id>__<provider id>`, with the person's login beside it in `….login` and the auth method in `….auth` (the deprecated config's old file, `lgtmoose__person__<user id>`, is still read until `lgtmoose migrate person-secrets --secrets-dir deploy/compose/secrets/person` moves it).

- `pnpm lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person` writes them (mode 0600) after the same GitHub check, creating `secrets/person/` (mode 0700) if it's missing.
- The runner runs as uid 10001, so it must own the directory and both files. Run as root, the command `chown`s them to 10001 itself. Run as anyone else, it prints the `sudo chown 10001 …` to run, and says reviews don't use the token until you have.
- A token that's stored but the runner can't read isn't skipped silently: the runner logs `personal credential problem` for that person, naming the file (never its value) and the `chown` it needs, and the PR's batches use the provider chain meanwhile.
- `auth remove --mine --secrets-dir deploy/compose/secrets/person` deletes them at once (there's no recovery window).
- There's no KMS here: the runner seals each handoff with a fresh AES-256-GCM key, copies it into the sandbox's own volume and gives the container the key, never the token. `docker inspect` shows the key, and the handoff is gone once the sandbox has read it.

## Model checks

A model the account can't call fails every review that reaches it. So LGTMoose checks each pinned model before the first review, and again on a schedule.

What's checked, per provider:

| Provider                                         | How                                                                                                                                                                                                                                                                                                 | When                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Bedrock (`claude-code` or `agent-sdk`)           | An inference profile (`us.…`, `global.…`) must exist in the region and be active. A bare model ID must exist and take on-demand calls. Either way the account must have model access and the model's agreement accepted. These are Bedrock control-plane reads, free and without calling the model. | `lgtmoose deploy`, and every 6 hours in the health check  |
| Anthropic API key (`claude-code` or `agent-sdk`) | `GET https://api.anthropic.com/v1/models/<model>` with the stored key. Free.                                                                                                                                                                                                                        | `lgtmoose deploy`, and every 6 hours under docker compose |
| OpenAI API key (`codex`)                         | `GET https://api.openai.com/v1/models/<model>` with the stored key. Free.                                                                                                                                                                                                                           | `lgtmoose deploy`, and every 6 hours under docker compose |

A few answers are reported as "couldn't check" rather than "can't be called". They never raise an alarm, and they don't stop another model of the same provider from clearing it:

- an API key that gets HTTP 403 on the models endpoint, or a 401 whose error doesn't call the key invalid (a restricted OpenAI key without `api.model.read` gets one, and still works for reviews). A 401 saying the key is invalid is "can't be called";
- any throttled or denied control-plane call;
- an API request that fails outright (no answer at all). Only the error's name is reported, never its message, which can quote the request's headers. A stored key with characters a header can't carry (a pasted line break, say) is "can't be called" without a request: store it again.

An active inference profile whose model the source region doesn't offer or doesn't know is "active, access not verified": Bedrock then reports model access as not granted whatever the account has, so it can't be read. Nothing says the model can't be called, so it counts as passing for the alarm (it can clear it), and deploy shows it as a note rather than a warning.

A bare model ID, `:200k`-style variants included, is checked as configured, since that's what Claude Code calls. One that takes only provisioned throughput can't be used: pin a model that takes on-demand calls.

Not checked, and listed under "Not checked:" at deploy with the reason: model aliases such as `sonnet`, which Claude Code resolves to a model ID only when it runs (pin model IDs to have them checked); ARNs, which are used as given; Vertex AI; Grok Build; and subscription sign-ins, which have no cheap way to ask. A model several tiers share is checked once.

- **At deploy.** A model that can't be called is a warning, before anything is deployed, naming the provider, the tiers, the model ID, the region and the fix: usually the Bedrock console's model access page, or the right profile ID. The deploy goes ahead, since a fallback provider may still cover it and model access can be granted after. The identity running `lgtmoose deploy` needs `bedrock:GetInferenceProfile`, `bedrock:GetFoundationModel` and `bedrock:GetFoundationModelAvailability`; without them, the models are reported as not checked.
- **In the health check.** The 6-hourly check sets the `LGTMoose` `ModelUnavailable` metric for each provider with a checked model: 1 when one of its models can't be called; 0 when none can't be called and at least one passed or is an active profile whose access couldn't be verified; nothing when every check of it couldn't run. A model that can't be called is reported the moment it's found, so a later check that hangs can't lose it; a provider is cleared once all its checks are done. No check is started with less than 60 seconds of the invocation left (one check takes at most 42: two Bedrock calls, each with two attempts and 5-second connection and request limits), and a provider it didn't finish is never cleared. Each provider has an alarm on it, `Lgtmoose-Workflow-ModelAlarm-<id>`; `aws cloudwatch describe-alarms --alarm-name-prefix Lgtmoose-Workflow-ModelAlarm` lists them. The log line `model unavailable` names the tiers, model, region and fix. A check that couldn't run (throttled, say) never raises the alarm. It doesn't hold it up either: when another of the provider's models passes, the provider reports 0, so a throttled check of a model that was unavailable can let the alarm clear until a later run finds it unavailable again. On AWS only Bedrock models are checked here: the Lambda's role may describe exactly the pinned profiles and models in the stack's region, plus `bedrock:GetFoundationModelAvailability` (granted on `*`: AWS's reference couldn't be confirmed to support resource-level permissions for it), and can't call any model or read any secret. An API key that stops working shows up as a run refused for auth instead (`CredentialProblem`). Under docker compose the runner already holds the keys, so it checks API-key models too. Compose can't run Bedrock providers at all (it refuses them at start), so there is no Bedrock model to check there. If a run ever has Bedrock checks but no Bedrock client, it logs `Bedrock models not checked` once rather than passing them silently.

If the Lambda runtime's own `@aws-sdk/client-bedrock` is missing a command the check needs, the model check logs `model checks not run` and is skipped. The credential check still runs and reports as usual.

A check doesn't reorder the fallback chain. A batch still tries the provider, and moves to the next one if the failure is one the chain falls back on.

### The coworker's Bedrock quotas

When `coworker.enabled` is on and its model runs on Bedrock, `lgtmoose deploy` also reads the account's Bedrock Mantle quotas for that model in the deploy region, before anything is deployed. New accounts start low. Each model request counts its input and its `coworker.model.maxTokens` against the input quota, so the deploy warns when:

- the input tokens per minute are under twice `maxTokens`: fewer than two requests a minute;
- the output tokens per minute are under `maxTokens`: one full reply doesn't fit.

Otherwise it prints both values. It finds the quotas by name ("[bedrock-mantle endpoint] Input tokens per minute for <model>", or "Bedrock Mantle input tokens…", as AWS wrote it before); when none names the model, it says to check them in Service Quotas instead. Bedrock takes increases to these quotas through an AWS Support case, not Service Quotas, and the warning links to it. The deploy goes ahead in every case. It reads each quota's applied value, or AWS's default where AWS gives no value for the account, and then says so, since a new account's own can be lower. So the identity running `lgtmoose deploy` needs `servicequotas:ListServiceQuotas` and `servicequotas:ListAWSDefaultServiceQuotas`. When it can't read them, deploy prints "Warning: couldn't check the coworker's Bedrock quotas" with the error, and deploys anyway.

## Secret contract

The credential broker and the CDK stacks rely on this.

- **Name:** `lgtmoose/provider/<id>`, where `<id>` is the provider's `id` in `lgtmoose.config.ts`. It's built by `SECRET_NAMES.provider(id)`, with the prefix in `PROVIDER_SECRET_PREFIX` (`@lgtmoose/config`).
- **Value:** the credential as plain text, exactly what the sandbox reads from `LGTMOOSE_PROVIDER_CREDENTIAL`. The sandbox trims it before use.
  - `oauth-token`: the `sk-ant-oat…` token from `claude setup-token`
  - `api-key`: the vendor's API key
  - `access-token` and `service-account`: the token or key
  - `vertex`: the Google Cloud service-account key file's JSON, on one line
  - `chatgpt-login`: the whole `auth.json` that `codex login` wrote, as JSON:

    ```json
    {
      "OPENAI_API_KEY": null,
      "tokens": { "id_token": "…", "access_token": "…", "refresh_token": "…", "account_id": "…" },
      "last_refresh": "2026-11-14T00:00:00Z"
    }
    ```

    Auth checks that `tokens.refresh_token` is present. When Codex refreshes the tokens during a run, the broker writes the new `auth.json` back to the same secret as a new version.

- **Tags** (keys in `PROVIDER_CREDENTIAL_TAGS`). They describe the secret without its value:

  | Key                 | Value                                    |
  | ------------------- | ---------------------------------------- |
  | `app`               | `lgtmoose`                               |
  | `lgtmoose:kind`     | `provider-credential`                    |
  | `lgtmoose:provider` | the provider `id`                        |
  | `lgtmoose:harness`  | `claude-code`, `codex`, `grok-build`, …  |
  | `lgtmoose:auth`     | the provider's `auth`, such as `api-key` |

  Storing again replaces the value with a new version and resets the tags and description, in case the provider's harness or auth changed.

- **Description:** says which provider and auth method the secret is for. It holds no value.

To find every provider credential, list secrets with the name filter `lgtmoose/provider/`, then keep only names that start with it. Secrets Manager's name filter also matches the prefix of later words in a name.

Bedrock providers have no secret: sandbox tasks call Bedrock with their IAM role.

Running `auth` again for a provider whose secret was removed in the last 7 days restores the secret, then stores the new value.

### A person's own token

- **Name:** `lgtmoose/person/<id>/<provider id>`, where `<id>` is the person's numeric GitHub user ID: `SECRET_NAMES.personProvider(id, providerId)`, prefix `PERSON_SECRET_PREFIX` (`@lgtmoose/config`). The deprecated config's old `lgtmoose/person/<id>` (`SECRET_NAMES.person(id)`) is read until it's migrated. Under docker compose, the file `lgtmoose__person__<id>__<provider id>` in `secrets/person/` (`LGTMOOSE_PERSON_SECRETS_DIR`).
- **Value:** what its auth method takes, trimmed: an `sk-ant-oat…` token, an API key, a Codex access token, or Codex's `auth.json` (with a refresh token). It's checked before it's stored, and again before the broker hands it to a review.
- **Tags** (keys in `PERSON_CREDENTIAL_TAGS`): `app` = `lgtmoose`, `lgtmoose:kind` = `person-credential`, `lgtmoose:person` = the user ID, `lgtmoose:login` = their login when it was stored, `lgtmoose:provider` = the personal provider's id, `lgtmoose:harness` and `lgtmoose:auth` = the provider's harness and the method stored, `lgtmoose:first-stored` = a short fingerprint of the credential, when it was first stored and the version it was last written as. That date counts only while the tag names the current version; otherwise the credential was stored on the current version's creation date.
- **Who reads it:** the credential broker alone, which also writes a ChatGPT sign-in's refresh back. No task definition, task role or execution role can.
- `@lgtmoose/person-credentials` stores, removes and describes one (never returning the value), for Secrets Manager and for the compose secrets directory. The CLI uses it, and so does the dashboard's token form on AWS (NIC-1231).
