# Dashboard

The dashboard shows open findings, review runs, learnings, provider usage and acceptance by rule category for the repositories you can see on GitHub. You can answer findings, and approve and reject learnings, there. Members of the organizations in `allowedOrgs` sign in with GitHub; nobody else can.

It's deployed by default as the `Lgtmoose-Dashboard` stack. Set `dashboard: false` in `lgtmoose.config.ts` to leave it out. With [docker compose](compose.md), it's the `dashboard` service: see [The dashboard](compose.md#the-dashboard) there for setting it up.

## Setting it up

1. Run `pnpm lgtmoose deploy`. With the dashboard on, deploy also copies the App's OAuth client (its client ID and secret) from `lgtmoose/github-app` into `lgtmoose/github-app-oauth`, the only GitHub credential the dashboard reads.
2. Deploy prints the dashboard's URL and its **callback URL**, `https://<id>.cloudfront.net/api/auth/callback`. Add the callback URL once in the GitHub App's settings, under **Identifying and authorizing users → Callback URL**. Without it, GitHub refuses the sign-in.
3. Open the dashboard's URL and choose **Sign in with GitHub**.

The stack's outputs `DashboardUrl` and `OAuthCallbackUrl` hold the same URLs.

## What it shows

| Page               | What's on it                                                                                                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repositories       | Each repository you can see that LGTMoose has reviewed: open findings, blocking ones, last review                                                                                                                                                                                         |
| Open findings      | Open findings, most severe first, with the PR, file and line, and who raised them. Once shadow mode is off, findings raised in shadow mode that were never posted and nobody answered aren't listed or counted                                                                            |
| Review runs        | The latest runs: when, which PR, kind, status, files, how long, cost, and the providers they used                                                                                                                                                                                         |
| Learnings          | [Learnings](learning.md) by status: pending ones with **Approve** and **Reject**, active ones with **Reject**, and retired ones. Each shows its scope, author, source PR and use                                                                                                          |
| Learn from history | Start a [bootstrap](learning.md#starting-with-your-history) on a repository you can write to, follow the bootstraps of your repositories, and approve or reject what they proposed, each with links to the comments it rests on, one at a time or with **Approve all** and **Reject all** |
| Usage              | Each provider's batches, tokens, cost, limit hits and fallbacks in your repositories over the last 30 days, this month's estimated spend against the [spend caps](costs.md#spend-caps), and the providers sitting out a cooldown now                                                      |
| Acceptance         | The [feedback report](feedback.md)'s acceptance by rule category, and its declined findings in your repositories                                                                                                                                                                          |
| Contributors       | Who opened a pull request LGTMoose reviewed, and whether their reviews run on their own Claude token or the shared provider; and a form to add, replace or remove your own token. See [Contributors and your own Claude token](#contributors-and-your-own-claude-token)                   |

Findings, runs and repositories can be filtered to one repository. Findings' and learnings' text is shown as plain text, never rendered as HTML or Markdown.

### Statuses

A run's Status says how it ended: `succeeded`, `covered` (another run's review already covered its head), `failed`, `superseded` (something newer stopped it: a newer push, or the pull request closing), or `turned away`. A run is turned away when its gate said no before it reviewed anything, and the status says why: "turned away: waiting for a trigger" (`review.on_push: manual` after the first review, a label or command trigger that hasn't fired, or automatic reviews paused), "turned away: waiting for CI" (`review.wait_for_checks`), "turned away: spend cap", "turned away: not a review trigger" (an event that doesn't start reviews here, such as a label that isn't the review label), "turned away: waiting on credentials" (its author hasn't stored a personal credential: see [Access](access.md)), or "turned away: a bot's or a fork's PR" (the access gate skips those). A turned-away run costs nothing and counts as a superseded one does everywhere else. Runs recorded before turned-away runs were kept (NIC-1221) show `superseded` for both.

### Decisions

Each review run decides: approve, changes requested or comment, from the open findings it counted. **Review runs** shows that in a Decision column, with "(shadow)" when the run was in shadow mode and nothing was posted, and the counts of open blocking, should-fix and nit findings. A covered, superseded, turned away or failed run decided nothing and shows `—`, as does one whose head moved before it decided (skipped), which never counts as the pull request's latest decision. **Just this PR** next to a pull request lists only its runs.

A pull request's findings page starts with its latest decision, the newest run's that decided anything, with a link to all its runs: for example, "Latest decision: Changes requested (shadow) at abc1234 · 1 blocking · 2 should-fix · 0 nits · run 5eba8380". When the decision counted more findings at some severity than the page lists open (its counts can include other reviewers' findings, unmet ticket requirements, or findings answered since), the page says so. "Copy for agent" starts with the same line, followed by what held approval back, as `lgtmoose findings --format md` does.

### Answering findings

**Just this PR** next to a finding opens that pull request's list of LGTMoose's findings. It shows the same findings, with the same answers, as [`lgtmoose findings`](commands.md#findings-outside-github-lgtmoose-findings):

- **Fixed** says you fixed it. That doesn't close it: the next review checks it again first and closes it only if the problem is gone. Until then it shows "Fixed: waiting for recheck by" whoever said so. The recheck closes it only when it names the changed file that holds the fix, which may be in another file or package than the finding. A finding on no line of a file (one about the whole pull request) can't be marked fixed: decline it instead.
- **Decline** asks for your reason (up to 2,000 characters) and closes the finding at once. The reason feeds [learning from outcomes](learning.md#learning-from-outcomes), as a reply on GitHub would. A pull request's author can't decline a blocking or protected finding; someone else with write access can.
- **Copy for agent** copies the pull request's findings as markdown for a coding agent, the same as `lgtmoose findings <owner/repo>#<n> --format md`, with how to answer each one from the CLI. Where the browser doesn't allow copying, the text is shown selected to copy by hand.

Each finding also shows why it's still open and who can unblock it, as the run that last considered it recorded (NIC-1202), in the same words as the summary comment and `lgtmoose findings`: for example, that nothing related changed since it was raised, that the recheck said it's fixed but didn't name the file that holds the fix, or that it needs a decline from someone other than the pull request's author. See [Why a finding is still open](commands.md#why-a-finding-is-still-open) for every reason. Once a run has given its reason, a finding marked fixed shows who marked it instead of "waiting for recheck"; one marked fixed after that run waits for the next one, with no reason yet.

The buttons show on LGTMoose's own findings in repositories you could write to when you signed in; **Fixed** only on one a recheck can check. An answer from the dashboard uses that same access from sign-in: the session keeps no GitHub token to ask again, so write access GitHub takes away still counts until you sign in again, or until the session ends (at most 8 hours). The CLI asks GitHub each time (within a minute's cache). The API checks the rest when you answer (the author rule, the finding's state, whether a recheck can check it) and says why if it doesn't take the answer.

### What was learned lately

Below the list, the Learnings page shows the learnings proposed in the last 7 days (pending or active) and the active learnings that weren't followed: a finding of their category was declined anyway though they were in its review's prompt. Sharpen one with a new learning, or reject it. See [Learning from outcomes](learning.md#learning-from-outcomes).

### Approving and rejecting learnings

**Approve** makes a pending learning active. **Reject** retires a pending or active one, like `@lgtmoose forget <id>`: its row and its history stay. Both go through the same policy as the PR commands, with you as the actor, so the `learning_events` history records your login:

- A repository or path learning needs write access or higher on that repository.
- An org-wide learning needs an owner of the org. For a user account in `allowedOrgs`, that user.

The dashboard learns your access when you sign in: the repositories listing GitHub returns for your own token includes your permission on each, and the org memberships API gives your role. Both are kept in your session. The dashboard never asks the App, so its private key stays out of the dashboard. The catch: a change on GitHub reaches the dashboard at your next sign-in, so access that was taken away lasts up to 8 hours. Signing out and in again picks up a change at once.

**Approve all** and **Reject all** on the **Learn from history** page do the same for each pending learning a bootstrap proposed, one at a time through the policy: each gets its own event, and those you don't have the access for stay pending and are counted as refused. Asking for a bootstrap needs write access to the repository, as GitHub said at sign-in, since it spends model time.

### Usage and acceptance

- Usage counts batches in your repositories only. This month's spend is shown per repository, against `budgets.perRepoMonthlyUsd`; the deployment's total, against `budgets.monthlyUsd`, only to an owner of one of the deployment's orgs. A repository's own lower caps in `.lgtmoose.yaml` aren't shown. Cooldowns apply to every review in the deployment, so everyone signed in sees them.
- The acceptance numbers per category cover every repository LGTMoose reviews, as the reconciler's report does; the dashboard can't split them by repository. Its list of declined findings shows only those in your repositories. Without a report yet (the reconciler writes one each day), the page says so.

### Contributors and your own Claude token

A pull request's reviews can run on its author's own Claude token instead of the shared provider (Bedrock, by default), when the author has stored one and the deployment has `personalCredentials` on. See [Credentials](credentials.md). The **Contributors** page shows where each person stands, and is where you store your own token.

**Who you see:**

- An owner of an allowed org sees everyone who opened a pull request LGTMoose reviewed (a run that succeeded) in that org's repositories that they could see at sign-in. For a user account in `allowedOrgs`, its owner sees its repositories' contributors.
- Anyone else sees only their own row.
- Nobody is ever shown a token: the dashboard can describe a stored token, never read it.

**What each row says:**

| Column         | What it means                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviews run on | **Own Claude token** when they've stored one and the deployment uses them; otherwise **Shared provider**. Bots always use the shared provider. A person whose pull requests were reviewed before user IDs were recorded shows **Unknown (no user ID recorded yet)** until their next one (or **Shared provider** while the deployment has personal tokens off). **Couldn't check** when the token store didn't answer just now. Your own row says **Unknown: sign in again** when your session is from before user IDs were kept |
| Stored         | When this token was first stored. Storing the same token again keeps the date; a new token starts it again                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Expires        | A year after it was first stored, as `claude setup-token` tokens last. From day 330 it's flagged to replace                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Last used      | When a review run last used it. On an owner's view of someone else, only runs in that owner's org's repositories count                                                                                                                                                                                                                                                                                                                                                                                                           |
| Last use       | How that run went, by its worst batch: through, refused, failed (a timeout or an error), or hit a plan or rate limit and fell back to the next provider in the chain                                                                                                                                                                                                                                                                                                                                                             |
| Cooling down   | Until when the person's token sits out after a limit or a refusal. It doesn't affect anyone else. Shown only on the person's own row, since it can come from a review in any org                                                                                                                                                                                                                                                                                                                                                 |

**Your token:** below the table, **Your Claude token** adds, replaces or removes your own token. Run `claude setup-token`, paste the token it prints (it starts with `sk-ant-oat`), read the warning about your plan's terms, the same one `lgtmoose auth claude --mine` shows, and confirm it. The token is stored under your numeric GitHub user ID, as `lgtmoose/person/<id>`, exactly as `lgtmoose auth claude --mine` stores it. **Remove token** stops LGTMoose using it at once: its secret is first overwritten with a tombstone, which every reader takes as no token, then scheduled for deletion. That doesn't erase your token: its version stays in the secret, readable by version ID by whoever may read the secret, until the secret and every version are deleted after 7 days. If you store a new token within those 7 days, the secret is kept, and the removed token's version stays in it, readable by version ID, though LGTMoose never uses it. Removing doesn't revoke the token with Anthropic either: if it may have leaked, revoke it there too, in your claude.ai settings.

You can only change your own token. The API takes your user ID from your session, which GitHub gave at sign-in, never from the request, and has no way to name anyone else. A session from before the dashboard kept user IDs can't change a token: sign out and in again.

**Under docker compose** the dashboard never mounts people's tokens (`secrets/person/`), since a file it could write is one it could read, and it faces the internet. So there:

- **Stored** and **Expires** say "Not available here", and so does **Reviews run on** while personal tokens are on (with them off, it says **Shared provider**, as everywhere; bots always do). **Last used**, **Last use** and **Cooling down** come from the database, as on AWS.
- There's no token form. **Your Claude token** shows the commands to run on the host instead: `pnpm lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person` to store yours, and `pnpm lgtmoose auth remove --mine --secrets-dir deploy/compose/secrets/person` to remove it. The token endpoints answer 409 with the same advice.

**Waiting on credentials**, for owners of an org in `allowedOrgs`: the open pull requests in their orgs' repositories that LGTMoose turned away because their author hasn't stored a personal credential, who opened each, and since when, longest waiting first. See [Access](access.md#waiting-on-credentials).

## How sign-in works

- The dashboard is one CloudFront distribution: the page from a private S3 bucket, and its API at `/api/*`. The browser only ever talks to that one origin, so there's no CORS and the session cookie is first-party.
- **Sign in with GitHub** uses the App's OAuth with a `state` value and PKCE. The code GitHub sends back is exchanged by the dashboard API, with the client secret, never in the browser.
- With your GitHub token, the API checks that you're an active member of an allowed org (for a user account in `allowedOrgs`, that you're that user) and whether you own it, and lists the repositories you can see through the App's installations there, with your permission on each. Then it drops the token: it's never stored or sent to the browser.
- You get a session for 8 hours, or less if GitHub's token expires sooner. The browser keeps a random token in an HttpOnly, Secure, SameSite=Lax cookie (`__Host-lgtmoose_session`); the database keeps only its SHA-256, with your login, your numeric GitHub user ID, orgs, the orgs you own, your repositories and the ones you can write to. Signing out deletes it.
- Every API answer is limited to the repositories you could see at sign-in. A repository you can't see answers "not found".

## Security

- The dashboard API is its own Lambda, separate from the internet-facing webhook gateway. It can read the database, `lgtmoose/github-app-oauth`, a signing key the stack generates, and one object in the artifact bucket: the feedback report, `reports/feedback/latest.json`. It can't read the App's private key, the webhook secret, any model credential, transcripts or anything else in that bucket. For the token form it may create, update, tag, describe (with its version dates: `ListSecretVersionIds`), delete and restore `lgtmoose/person/*` secrets, and take `AWSPREVIOUS` off a removed token's version (`UpdateSecretVersionStage`, for that stage only: moving `AWSCURRENT` is denied), and nothing else; it can never read one's value (an explicit deny on `GetSecretValue`), and a deletion is always recoverable for at least 7 days (denied when forced or shorter). Which person's secret a request may touch is decided in code: only the session's own user ID.
- Requests that change anything (signing out, approving and rejecting learnings, answering a finding, storing or removing your Claude token) must be POSTs from the dashboard's own origin (`Origin`, and `Sec-Fetch-Site` when the browser sends it), with the session cookie.
- The API also serves [`lgtmoose findings`](commands.md#findings-outside-github-lgtmoose-findings) and [`lgtmoose runs`](commands.md#a-pull-requests-runs-lgtmoose-runs): a pull request's findings list, answers to them, and its runs, with the person's GitHub token in an `x-lgtmoose-github-token` header instead of a session. Only those three endpoints take one, and only for one pull request, and a request with a token never reads the session cookie. GitHub says whose token it is and what they can do on the repository, and answering also needs a token GitHub shows can write (the `repo` scope). As at sign-in, a token sees only repositories of an allowed org its person is an active member of (or their own account's), so it must be able to read that membership (`read:org`, or a fine-grained token's Members permission); reading a public repository isn't enough. The token is never stored or logged. A token that isn't shaped like one, or an installation token (`ghs_`), is refused without asking GitHub. By the token's hash, a token GitHub refused is refused again for ten minutes without asking, and a verified login is kept for an hour after its last use; membership and permissions are read again after a minute. These caches are per Lambda instance (or per compose server), and nothing caps lookups across them: the abuse limit is API Gateway's throttle (compose: the server's rate limit). The remaining risk is that a flood of distinct bad tokens, within that throttle, makes as many `/user` calls to GitHub from the dashboard's address.
- A learning outside your repositories and orgs answers "not found", whether or not it exists.
- A Claude token sent from the token form goes only to the person-credential store. No API answer holds it (not even an error about it), the page clears the field as soon as it's sent, and the API logs only who stored or removed a token, never the token or a store error's message. A body that isn't JSON is refused without quoting it.
- CloudFront sends these headers on every response: a Content-Security-Policy that allows scripts, styles and connections only from the dashboard itself and no framing, HSTS for two years, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- The API is throttled to 10 requests a second (bursts of 20).

Under docker compose, one Node server sends the same headers and does the same checks, with the same rate limit per client address. It holds a database login of its own, which can read reviews and change only its sessions, learnings' status and the answers to findings, and reads the feedback report through a view of that one artifact. It has the OAuth client and its signing key, in a secrets directory of its own, and no other secret, no Docker socket and no App private key. It never mounts `secrets/person/`, where people's own Claude tokens are: so under compose the Contributors page shows token status as not available, has no token form, and people store and remove theirs with `lgtmoose auth claude --mine --secrets-dir deploy/compose/secrets/person` on the host. See [The dashboard](compose.md#the-dashboard).

See [Security](security.md) and the threat model in `SECURITY.md`.

## Known limits

- What you can see and change is fixed at sign-in: someone removed from the org or a repository, or whose write access or ownership is taken away, keeps what their session shows and can still approve and reject there for up to 8 hours. Sign-out ends it at once; there's no way yet to end someone else's session except deleting their rows from `dashboard_sessions`.
- A person with a session sees every open finding in their repositories, including its text, as they would on GitHub.
- Only repositories of the App's installations on allowed orgs are listed, at most 2000 per person.
- On AWS, the dashboard's API Gateway URL is reachable directly too, but browsers never send the session cookie there.
- On AWS there's no custom domain yet: the dashboard is at its `cloudfront.net` address. Under docker compose it's at `DASHBOARD_ORIGIN`, behind your reverse proxy.
- Runs show their providers only where usage was recorded; otherwise "—".
- Acceptance by category is deployment-wide, not per repository (see above). Its per-category numbers say nothing about any one repository's findings.
- The learnings page shows the newest 200 learnings of a status, without paging.
- The Contributors page lists at most 500 people, most recently reviewed first. An owner's view is fixed at sign-in like everything else: someone who stops owning the org still sees everyone's status until their session ends. It shows status only, never a token.
- On AWS each Lambda instance makes at most 8 Secrets Manager lookups of tokens at once, for all the pages it serves, and pages share a lookup already running for the same person. It keeps each answer (when the token was stored, never the token) for 90 seconds, so a new, replaced or removed token can take that long to show on another instance. The instance that made the change shows it as soon as Secrets Manager does: for a minute after it, an answer that still says the opposite (Secrets Manager can lag right after a write) isn't kept, so the next load asks again. A page waits at most 8 seconds for lookups: a row not answered by then says **Couldn't check**, and a lookup still queued for its turn then never starts for that page. One already running finishes, and its answer is kept for the next load.
- People whose pull requests were all reviewed before NIC-1230 recorded authors' user IDs are listed by login, with no token status, until their next reviewed pull request. Such a login joins a person's row only when it's their current login; one they had before renaming stays a row of its own, since it may since have been someone else's.
- `lgtmoose destroy` leaves `lgtmoose/github-app-oauth` in Secrets Manager, like the App's other secrets.
