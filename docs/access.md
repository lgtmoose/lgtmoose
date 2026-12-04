# Access: reviews on each person's own credentials

With a provider marked `credentials: "personal"`, LGTMoose reviews each person's pull requests on their own credential, and a person who hasn't added one doesn't get a review. Their pull request says so, and says how to add one. This page covers that gate: what it decides, what the pull request shows, the `access` settings, and how to roll it out. [Providers and auth](credentials.md) covers storing the credentials themselves.

A deployment without personal providers has no gate: every pull request is reviewed on the shared providers, as before. A deployment can also have only personal providers, with no shared one: the gate then decides everything, and every review, reply judgement, explain and verification runs on the pull request author's credentials or doesn't run.

## What the gate decides

Before it clones anything or reserves any spend, the prepare step looks up which of the deployment's personal providers the pull request's author has a credential stored for. Then:

| The author                               | `access`                                                             | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Has a credential for a personal provider | any                                                                  | Reviewed on it. Their stored personal providers are tried in config order.                                                                                                                                                                                                                                                                                                                                                                         |
| Has none                                 | `whenMissing: "block"` (the default)                                 | Not reviewed. The run is turned away ("turned away: waiting on credentials" on the dashboard's Review runs page and in `lgtmoose runs`), the commit gets a check run, and the pull request gets [the credentials comment](#the-credentials-comment). Nothing is cloned and nothing is spent. A `review` or `full review` command on a commit that was already reviewed gets the comment but no check run, so the commit's passing check run stays. |
| Has none                                 | `whenMissing: "notify"`                                              | Reviewed on the shared providers, and the pull request gets the same comment, saying it will be reviewed on shared credentials for now. No check run.                                                                                                                                                                                                                                                                                              |
| Is a bot, or the PR comes from a fork    | `bots: "skip"` (the default)                                         | Not reviewed, and nothing is posted ("turned away: a bot's or a fork's PR"). A bot and a fork can't store a credential. A PR whose head repository was deleted, or whose author GitHub can't name, counts as one too.                                                                                                                                                                                                                              |
| Is a bot, or the PR comes from a fork    | `bots: "shared"`                                                     | Reviewed on the shared providers.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Hit a limit on their credential          | `whenLimited: "next-personal"` (the default), `"wait"` or `"shared"` | Their next stored personal provider, then a wait for a free slot; the same, on their first stored one only; or the shared providers. With `next-personal` and `wait` the batch never uses the shared providers: see [When their credentials are limited](#when-their-credentials-are-limited).                                                                                                                                                     |

`notify`, `bots: "shared"` and `whenLimited: "shared"` need a provider with `credentials: "shared"`: the config refuses them without one.

The gate runs after the review's trigger: a pull request that waits for a trigger or for its CI is turned away for that, and says so, before its credentials are looked up.

### When their credentials are limited

With `whenLimited: "next-personal"` or `"wait"`, a batch runs on its author's credentials or not at all. It waits only for credentials that hit a rate or plan limit, or whose slots were all busy: when every one it tried was, the batch waits 5 minutes and tries them again, up to 12 rounds (about an hour). It doesn't wait for one that was refused, or that is cooling down after a refusal: waiting won't fix a revoked key.

A batch ends unreviewed, waiting on its author, when none of their credentials came free in time, or none could be used now (not stored, cooling down after a refusal, or unreadable). The review is posted incomplete, its summary says how many batches are "waiting on the author's own credentials", and its check run is titled "Waiting on the author's credentials". The files those batches had are reviewed on the next run, after a push or a `review` command.

A batch whose author's credential was used and failed for any other reason (its task crashed, it left no usable output, or the credential was refused there and then) is reported as failed, not as waiting on the author. So is a batch where the credential broker's lease step itself failed for every credential it tried, and none of the author's was limited, busy, unusable or not stored: nothing waits on the author there either. It never moves to the shared providers. With `"wait"`, a batch uses only the first credential the author stored: a limit waits on that one, and any other outcome ends the batch, rather than try another.

When LGTMoose can't check which credentials the author stored (Secrets Manager refused the lookup, say), it doesn't post the notice. The batches try each personal provider and still never use the shared providers. If the review ends up waiting on the author, its summary says the lookup failed, since they may have stored none.

A credential cooling down after a limit is still tried: the prepare step names it rather than send the run to the shared providers, and the batch waits for it.

The verifier checks such a run's findings on the author's credentials too: each verifier batch tries their stored personal providers, `roles.verifier` first if it names one, on each provider's deep-tier model, and waits for a slot as a review batch does. If none comes free, verification is skipped: the findings are posted unverified, and the summary's verifier line says how many verifier runs were skipped because the author's own credentials were limited or unavailable. It never moves to the shared providers. Without the wait (`whenLimited: "shared"`, `notify`, `bots: "shared"` or the deprecated `personalCredentials`), the verifier runs on the shared providers, as before.

With `whenLimited: "shared"`, and with the deprecated `personalCredentials`, a batch moves on to the shared providers instead, as before.

### Replies and `explain`

A reply judgement and an `@lgtmoose explain` on a pull request run on its author's credentials, whoever asked. The pull request is reviewed on its author's credentials or not at all, and a deployment with only personal providers has nothing else to answer on. On a pull request whose author has stored nothing, a run for replies or explains is turned away. When it would also review new commits, it's turned away like a review, with the check run and the comment. When it reviews no new code (the head was reviewed, or its review waits for the repository's trigger), nothing is posted: an `action_required` check run would keep an already reviewed commit from merging, and the comment would say the pull request wasn't reviewed. The run is recorded as turned away with "no credentials to answer replies", which leaves the pull request on or off the **Waiting on credentials** list as it was. The replies and explains stay unanswered, and the reconciler doesn't ask for a run for them while the author has nothing stored, since it would be turned away again. Once the author stores a credential, it queues a run for them: the review of the pull request when that waits too, which answers them, or else a run for the replies alone. On a bot's or a fork's pull request, which the gate skips, they're marked skipped, since no run will answer them.

### How it's looked up

On AWS the control task describes the author's secret for each personal provider (`lgtmoose/person/<user id>/<provider id>`) with `DescribeSecret`. Its role may describe `lgtmoose/person/*` and is denied `GetSecretValue` there: it never reads a credential. Only the credential broker does, when it leases one for a batch. A secret that doesn't exist, is scheduled for deletion, or holds the tombstone a removal leaves counts as not stored. For the provider the deprecated `personalCredentials.claude` stands for, the old name `lgtmoose/person/<user id>` counts too.

Under docker compose the runner checks whether the person's file is in the person secrets directory: `lgtmoose__person__<user id>__<provider id>` (or `lgtmoose__person__<user id>` for the deprecated name), not empty. It never opens it.

When the lookup fails (Secrets Manager throttled it, say), the run goes on as if the author had every personal provider stored, and posts no comment: the broker finds out what is stored when it leases a batch, as it would without the gate. The control task logs `author credentials not looked up`. A wrong "add your credentials" comment would be worse than none.

## The credentials comment

A pull request gets one comment, with the hidden marker `<!-- lgtmoose:credentials-required -->`. The first turned-away run creates it, and every later one finds it by its marker and edits it in place, so a pull request never gets a second. It names the author, so GitHub notifies them:

> **LGTMoose hasn't reviewed this pull request yet.** This deployment reviews each person's PRs on their own credentials, and @octocat hasn't added any.
>
> Add one of these, then push or comment `@your-app review`:
>
> | Provider | Accepts                                | Add it                                                               |
> | -------- | -------------------------------------- | -------------------------------------------------------------------- |
> | `claude` | Claude plan token or Anthropic API key | Contributors page, or `pnpm lgtmoose auth claude --mine --id claude` |
> | `codex`  | ChatGPT sign-in or OpenAI API key      | Contributors page, or `pnpm lgtmoose auth codex --mine --id codex`   |
>
> Your credential is used only for PRs you open, never for anyone else's.

The table lists the config's personal providers, each with what a person may store for it (its `auth` list). "Contributors page" links the dashboard's Contributors page when the dashboard is deployed; under docker compose, where the dashboard has no token form, only the command is shown. The handle is the App's, or the first of `commandAliases` when the App's name can't be read.

The check run on the commit is titled "Add your credentials to get a review". Its conclusion follows the repository's `gate.check_run`: `action_required` when it's `required` (the default), so a branch protection rule on the check keeps the pull request from merging unreviewed; `neutral` when it's `optional`; none when it's `off`.

Once a later run reviews the pull request on the author's own credential, the comment is edited to say so: "**Credentials added.** LGTMoose reviewed this pull request on @octocat's own credentials", with the provider when the broker recorded it.

### After they add one

The author's next push, or a `review` command, reviews the pull request. They don't have to do either: the [reconciler](architecture.md) looks at open pull requests whose latest run was turned away for credentials, and queues a review of the current commit once the author has one stored. It does that once per turned-away run. The run it queues isn't held back by the repository's `review` trigger (a review label, `on_push: manual`, a `review` command or `auto_pause_after`): the turned-away run had already passed it. It isn't a requested review either, so it doesn't lift the pull request's spend caps or restart its automatic-review count. It looks each author up once per sweep (every 30 minutes by default), at most 25 authors, starting from a different author each sweep, so a large backlog is worked through over a few sweeps. The `CredentialsAdded` metric counts the reviews it queued.

## Waiting on credentials

The dashboard's Contributors page has a **Waiting on credentials** list for owners of an org in `allowedOrgs`: the open pull requests in their orgs' repositories whose latest run was turned away for credentials, who opened each, and since when, longest waiting first. Runs that decide nothing are passed over: one superseded by a newer run, one for an event that isn't a trigger, and one for replies turned away with nothing posted. Anyone else doesn't see it. Their own pull requests already say so.

## Rolling it out

Moving a team from shared credentials to their own:

1. Add the personal providers to `lgtmoose.config.ts` beside the shared one, with `access: { whenMissing: "notify" }`, and run `lgtmoose deploy`. Everyone is still reviewed, on the shared provider until they add a credential, and each pull request whose author hasn't gets the comment saying how.
2. Tell the team, and watch who adds one on the Contributors page. With `notify`, a run isn't turned away, so the Waiting on credentials list stays empty: the comments on pull requests and the Contributors page show who hasn't.
3. Switch to `whenMissing: "block"` (or remove `whenMissing`: it's the default) and deploy. From then on a pull request whose author hasn't added a credential isn't reviewed. Watch **Waiting on credentials**: each one there is a person to nudge.
4. Once nothing uses the shared provider (no `notify`, `bots: "shared"` or `whenLimited: "shared"`, and the shared provider's usage on the dashboard's Usage page has stopped), remove it and deploy. Bots' and forks' pull requests are then skipped (`bots: "skip"`).

### The deprecated `personalCredentials`

`personalCredentials: { claude: true }` keeps today's behaviour until it's removed: no lookup, no gate and no comment. A PR whose author stored a Claude token is reviewed on it first, and everything else on the shared providers, as before. Bots and forks are reviewed on the shared providers. Replace it with a personal provider and the `access` block to get the gate.
