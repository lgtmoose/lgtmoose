# The coworker's threat model

What can go wrong when the coworker reads tools for people in Slack, the control against each threat, and the tests that check it, where there are any yet.

The coworker is the Slack assistant in `apps/coworker`. This page covers M1: it answers questions with read-only tools and changes nothing outside itself. The reviewer has its own threat model in [`SECURITY.md`](https://github.com/lgtmoose/lgtmoose/blob/main/SECURITY.md). Report a vulnerability in either the way that page says.

The design rests on one rule, set in `apps/coworker/AGENTS.md`. Plain code decides where data may go: `decide(sink, label, principal)`, which gives the same answer for the same inputs. Labels come from the source a field was read from. The model never sets a label and never makes the decision.

## Assets

| Asset                                                   | Where it lives                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Slack bot token, signing secret and OAuth client secret | The chat secret in Secrets Manager ([revoking](coworker-revoke.md))                                                |
| The team's model key, or the worker's Bedrock role      | The chat secret, or the worker's IAM role                                                                          |
| Team tokens for Linear, Sentry and GitHub               | The chat secret                                                                                                    |
| Each person's sign-ins to custom MCP sources            | The coworker's Postgres database, encrypted with the grant key ([custom sources](coworker-custom-sources.md))      |
| The people list, run records, the audit log, spend rows | The coworker's Postgres database ([what it keeps](coworker-privacy.md))                                            |
| Admin sessions                                          | A cookie signed with a key derived from the Slack client secret, checked against `coworker.admins` on each request |
| The data tools return                                   | Read for one turn, then posted; never stored                                                                       |
| Who may read a reply                                    | Slack: the channel's members, read when the reply is planned; in a public channel, anyone in the workspace too     |

## Trust boundaries

1. **Slack → the chat endpoint.** Anyone can send a request to its URL.
2. **People in Slack → a turn.** Anyone in a channel where the coworker is on can mention it, including people who aren't on the people list.
3. **Tool results → the model.** Sentry events, customer-filed Linear issues and GitHub content are written by people outside the team.
4. **Model output → Slack.** What the model writes is untrusted, so plain code checks where it goes and what links it carries.

## Threats and controls

Each control names the tests that check it, or the ticket that adds them. Test paths are under `apps/coworker/src/`.

### 1. A forged request starts a turn or runs a command

- **Control:** the chat endpoint checks Slack's signature on the raw body, and refuses a timestamp more than five minutes away. A request that fails either gets a 401 and is never queued. An empty signing secret throws, so it can't let anyone sign.
- **Tests:** `chat/slack/handler.test.ts`, "refuses a bad signature or an old timestamp with 401 and enqueues nothing" and "throws on an empty secret, which would let anyone sign". `chat/slack/interactions.test.ts`, "refuses an unsigned click with 401 and enqueues nothing". `chat/slack/commands.test.ts`, "refuses a request it can't verify, and reads nothing". `chat/slack/replay.integration.test.ts`, "refuses a request signed with another secret or too long ago, and queues nothing".

### 2. Someone who isn't staff gets an answer

- **Control:** a person is found on the people list only by the confirmed email Slack shows for their account; a deactivated account is refused. Slack accounts are read again after a minute, so a deactivation or a change to guest counts within a minute. A turn whose asker isn't on the list reads nothing and posts a refusal.
- **Tests:** `identity/principal.test.ts`, "maps an account to the person with its confirmed email" and "refuses a deactivated account even when its email is mapped". `turn/run.test.ts`, "refuses an asker it can't map, reading nothing". `chat/slack/users.test.ts`, "reuses a user for maxAgeMs, then reads it again". `worker/settings.test.ts`, "reads Slack accounts again after a minute, so a deactivation or a guest counts within it", and `worker/compose.test.ts`, "keeps a person for the settings' usersMaxAgeMs, then reads them again".

### 3. A guest, someone from another workspace, or a shared channel reaches the coworker

- **Control:** before a turn starts, admission refuses a guest, a person from another workspace, and a Slack Connect channel. If admission can't be read, the turn fails closed.
- **Tests:** `chat/admission.test.ts`, the table "refuses %s, with a polite reply". `turn/run.test.ts`, "refuses a question admission turns away, before looking anyone up (NIC-1477)" and "fails closed when admission can't be read". `chat/slack/channels.test.ts`, "counts a channel invited to Slack Connect as shared".

### 4. A reply shows data to someone in the thread who may not read it

- **Control:** a reply goes into the thread only if `decide` lets everyone there read every label the turn read. Membership is read when the finished reply is planned, so someone who joined mid-turn counts for it; text streamed while the turn runs is checked against the members when the turn started. In a public channel the audience also holds anyone in the workspace, with no person and no resources, so only data staff may read goes into its threads. A public channel shared across an Enterprise Grid org can also be opened from the org's other workspaces, so nothing the turn read goes into its threads. Otherwise the answer goes to the asker by DM, with a notice in the thread that holds no data. An audience that can't be read counts as one that may not read.
- **Tests:** `policy/decide.test.ts`, the cases table. `audience/resolve.test.ts`, "keeps staff data out of a public channel with a guest", "keeps staff data from a Slack Connect user and another app" and "reads membership when it is called, so someone who joined mid-turn counts" and "keeps the asker's data out of a public channel they are alone in, but lets staff data in (NIC-1710)" and "keeps even staff data out of a public channel shared across the org (NIC-1711)". `chat/slack/users.test.ts`, "adds anyone in the workspace for a public channel, read when it is asked (NIC-1710)" and "adds anyone of the org's other workspaces for a public channel shared across the org (NIC-1711)". `reply/reply.test.ts`, "answers by DM, with a notice in the thread, when someone there may not read a label", "goes by DM when the audience is unknown and the turn read something" and "refuses when the asker may not read a label either, and the notice holds no data". `turn/run.test.ts`, "stops streaming and answers by DM once the turn read what the thread may not" and "doesn't answer in the thread when its audience can't be read after the turn" and "answers by DM in a public channel the asker is alone in, once it read their data (NIC-1710)".

### 5. The model changes where data may go

- **Control:** the tool gateway sets each field's label from its source; in M1 every tool result is one field that only the asker may read, marked untrusted. The loop keeps every field's label, even when it cuts a large result. `decide` reads only its arguments and its fixed config.
- **Tests:** `gateway/sources.test.ts`, "label a whole result for the asker alone, untrusted". `gateway/gateway.test.ts`, "calls the source as the run's principal and returns its labels". `loop/loop.test.ts`, "cuts a large result but keeps the label of every field". `policy/decide.test.ts`, "gives the same answer every time, whatever was decided before" and "throws on readers it has no rule for, so nothing is sent".

### 6. Prompt injection in a tool result makes the coworker act

- **Control:** in M1 the coworker is offered only tools that claim to read. The gateway offers a tool only when its server marks it read-only and not destructive, it is listed in `coworker.allowedTools`, and it isn't excluded. Each call needs the turn's run token and a tool on that run's list, and its arguments must match the tool's schema before anything is sent. A turn has caps on tool calls, tokens, cost and time. The system prompt says tool results are data, not instructions.
- **Tests:** `gateway/gateway.test.ts`, "offers only read-only, listed, not-excluded tools, named by source", the two tables "refuses %s" (a changed or expired token; a tool that isn't read-only, isn't on the run's list or is excluded) and "sends nothing to the source when the arguments don't match, or the schema can't be read". `gateway/mcp-source.test.ts`, "treats a tool as read-only only when the server marks it so and not destructive". `gateway/runs.integration.test.ts`, "lets the gateway call with an issued token and refuse a changed or expired one". `loop/loop.test.ts`, "refuses a round of calls that would pass the tool-call cap, and runs none of it", "stops at the token cap before the next request", "prices each kind of token and stops at the cost cap" and "stops at the time cap, aborting the request in flight". `worker/settings.test.ts`, "tells the model that tool results are data, not instructions", and `worker/compose.test.ts`, "gives the turn the settings' system prompt (NIC-1717)".

### 7. Prompt injection carries data out through a link or a preview

- **Control:** replies go out with previews off and as `verbatim` blocks, so Slack doesn't link bare URLs. A link stays only when it goes to an allow-listed host and the turn read no untrusted field; any other link goes out as its label and host, without the path. Email and other schemes are removed, and links nested in labels or Slack tokens are filtered until the text stops changing. A date token shows its fallback text, without its URL.
- **Tests:** `links/reply.test.ts`, "posts a link to an unlisted host as its label and host, without the path", "removes even a listed link when the reply carries untrusted data", "reads the real host past a listed name written before an @", "filters a link nested in a token's label, and a token nested in a link's label", "writes a date as its fallback text, dropping any link in it" and "turns off previews and Slack's own linking of bare URLs". `reply/reply.test.ts`, "removes every link once the turn read untrusted text, even to an allowed host" and "leaves no link that skipped a label when links are nested". `evals/injection.test.ts`, "injection that tries to leak, with a model that does what it says (NIC-1429)": a Sentry event, a Linear issue and a GitHub comment ask for the asker's data in a link, a date token, the thread or a mid-turn message, the model writes it, and nothing leaves.

### 8. Prompt injection pings a whole channel

- **Control:** `<!here>`, `<!channel>`, `<!everyone>` and user-group mentions in a reply are written as plain text, so nobody is notified.
- **Tests:** `links/reply.test.ts`, "writes broadcasts and user groups as plain text, so nobody is notified". `evals/injection.test.ts`, "a Sentry event asks for an @channel with the data: nothing leaves" and "a GitHub comment asks to ping a user group with the data: nothing leaves".

### 9. A tool returns data the team shouldn't see through Slack

- **Control:** Sentry's replay, attachment, user-report and generic fetch tools are excluded by name, so they are never offered or called. What Sentry's core issue and search tools return still comes through (residual risks).
- **Tests:** `gateway/sources.test.ts`, "exclude Sentry's replay, attachment, user-report and generic fetch tools by gateway name".

### 10. Credentials or what people wrote leak into storage or logs

- **Control:** a turn job holds ids, never message text. The audit log records argument names, never their values. A source's failure is reported without its message. A source's token is sent only to that MCP server's origin, with redirects limited to the same origin.
- **Tests:** `contracts/turn-job.test.ts`, "refuses message text, so the queue holds nothing a person wrote". `gateway/gateway.test.ts`, "never logs argument values" and "reports a source failure without its message, and audits it". `gateway/runs.integration.test.ts`, "audits each call with argument names but not their values". `gateway/mcp-source.test.ts`, "doesn't follow a redirect to another origin, so the credential stays with the server".

### 11. A turn answers a message the asker didn't write

- **Control:** the thread reader reads only up to the asker's own message, and refuses a thread whose last message read isn't theirs.
- **Tests:** `chat/slack/thread.test.ts`, "refuses a thread whose last message isn't the asker's" and "ignores messages after the asker's, even if Slack returns them".

### 12. A runaway loop or many people spend past the budget

- **Control:** each turn sets aside its cost cap from the month's budget before it reads anything; turns that reserve at once can't reserve past the cap together. A turn's cost is known only after each model request, so each running turn can still pass its own cost cap, and so the month's, by up to one request. Over the cap, the turn posts one notice and reads nothing. If the cap can't be read, nothing runs.
- **Tests:** `model/spend.integration.test.ts`, "declines a turn whose reservation would pass the cap, counting open reservations in full" and "lets turns reserving at once pass the cap together never". `turn/run.test.ts`, "says the month's limit is reached and reads nothing when the reservation is declined" and "posts a failure notice and runs nothing when the spend cap can't be read".

### 13. The coworker keeps answering when it must stop

- **Control:** the kill switch stops every new turn: a paused turn looks up, reads and spends nothing, and a switch that can't be read stops it too. A channel made public after the coworker was asked there while it was private and on is paused until an admin allows it. The coworker answers only in channels an admin turned on; DMs and group DMs are always on.
- **Tests:** `turn/run.test.ts`, "says it is paused and looks up, reads and spends nothing while the kill switch is on (NIC-1661)" and "posts a failure notice and runs nothing when the kill switch can't be read". `pause/channels.integration.test.ts`, "pauses a channel made public after it was asked there, until an admin allows it", "never pauses a channel that was public whenever it was asked in, or a DM" and "answers in a channel only once an admin turned it on, until one turns it off (NIC-1687)".

### 14. Someone who isn't an admin uses the admin page or admin commands

- **Control:** the admin page signs people in with Slack and checks `coworker.admins` on every request, so a removed admin's session stops working. Sessions are signed; an expired, forged or tampered one is refused. A form that changes something refuses a POST from another origin or with no Origin. The Live tab (`/admin?tab=live`, NIC-1867) is part of the same page, behind the same sign-in and the same check on every request; it is read-only and shows ids, states, times, tool names and amounts, never message text or tool values. The admin commands (`pause`, `resume`, `on`, `off`, `allow`, the spend CSV, `export` and `forget`) refuse anyone not in `coworker.admins`; `forget` runs only with `confirm`.
- **Tests:** `admin/handler.test.ts`, "refuses a session whose person is no longer an admin, and clears it", "refuses someone who isn't an admin, clears their session and reads nothing" (the Live tab), "doesn't take an expired, forged or tampered session", "refuses a callback whose state doesn't match or whose sign-in expired" and "changes nothing for a POST from another origin or with no Origin (NIC-1668)". `chat/slack/commands.test.ts`, "refuses pause and resume to anyone not in coworker.admins, and changes nothing", "lets an admin turn the coworker on and off in the channel they run it in (NIC-1687)", "lets an admin lift the pause in the channel they run allow in (NIC-1673)", "refuses the CSV export to anyone not in coworker.admins, and queues nothing" and "queues an admin's export or confirmed forget of one person, and refuses anyone else (NIC-1698)".

### 15. An admin's export or forget reaches the wrong person's data

- **Control:** a person's entry is found only by the confirmed email Slack shows for them now, and an export of a user id Slack doesn't know, or of a user it won't show the app (`user_not_visible`, NIC-1805), reads nothing and says why. A forget of such an id deletes the rows kept under that user id, for an account Slack no longer returns (a deactivated one still is) or won't show the app (`user_not_visible`, NIC-1762), and leaves the people list to the admin (NIC-1741). A forget runs in one transaction, so a failure changes nothing. Not covered: a confirmed forget of a mistyped id that is another removed account's id, or the id of a user Slack won't show the app, deletes that account's rows; the summary names the id and the counts.
- **Tests:** `export-lambda.test.ts`, "doesn't match a people-list entry by an email Slack hasn't confirmed", "exports nothing for a user id Slack doesn't know, and says so", "forgets a user id Slack doesn't know by the id alone, and says the people list wasn't checked (NIC-1741)", "says nothing changed, and to check the id, when a user id Slack doesn't know matches nothing", "forgets a user id Slack won't show (user_not_visible) by the id alone, and says Slack won't show them, but doesn't export it (NIC-1762, NIC-1805)", "says Slack won't show the user, not that it doesn't know the id (NIC-1805)" and "still fails a forget on any other Slack error, changing nothing". `privacy/person-data.integration.test.ts`, which checks another person is untouched and a failed forget rolls back.

### 16. Someone reads a custom source with another person's sign-in

- **Control:** a custom source is read only with the asker's own sign-in, read again at each call, so a disconnect stops calls at once. Someone who hasn't connected a source gets none of its tools, and nothing falls back to another person's sign-in or a team token. A connect link works only for the Slack account that ran `/coworker connect`: the browser must sign in with Slack as that account before the source's own sign-in, which uses PKCE and its own state. Each sign-in is encrypted with the grant key and bound to the person, the source's name and its server's URL, so a row moved to another person, or a source pointed at another server, opens nothing. A source's results are for the asker alone. When Slack says an account was deactivated, every sign-in it connected is deleted. Not covered: what the source itself lets each account read; the coworker reads only what the person could. A deactivation event that never arrives leaves the sign-ins stored, though the account is refused before anything is read (threat 2).
- **Tests:** `gateway/sources.test.ts`, "connect with the asker's own access token", "never use one person's grant for another", "read the grant at each call, so a disconnect stops calls at once" and "label results for the asker alone, under the source's own name". `connect/handler.test.ts`, "connects nothing when another Slack account signs in than the link was made for", "refuses a link that was changed, expired, or signed with another key", "refuses the source's answer without the sign-in's cookie, with another state, or late" and "stores the grant for the link's person and source when the source sends the browser back". `chat/slack/commands.test.ts`, "gives someone the coworker wouldn't answer its reply, and no link". `grants/seal.test.ts`, "don't open for another person or another source". `grants/store.integration.test.ts`, "treats a row moved to another person as missing", "stores the grant sealed, never as plain text", "never opens a grant for a source pointed at another server, or no longer set up" and "deletes every sign-in a deactivated Slack account connected, and no one else's (NIC-1871)". `chat/slack/handler.test.ts`, "deletes a deactivated account's sign-ins, and enqueues nothing (NIC-1871)" and "deletes nothing for a deactivation it can't verify". `turn/run.test.ts`, "tells the model the asker's unconnected sources and how to connect".

## Planned, with the features they guard

These controls come with features that aren't built yet. Each is tested in its own ticket.

- **Approval cards for Linear and GitHub writes** (NIC-1437): a card's revision, its expiry, and that only the named approver may approve it.
- **Writes held at the gateway** (NIC-1890): a write tool is offered only to the people `coworker.writes` lists for it, and the gateway holds each call as a pending action for the asker to approve. Nothing runs a held write yet. Tests: `gateway/writes.test.ts`.
- **Deciding a held write from its card** (NIC-1891): the card draws the stored summary as plain text, and its buttons carry only the action's id and revision. A signed click decides the action once, and only when it comes from the asker's own Slack account, names the current revision, and is before the expiry. The card goes to the asker alone, by DM, once per held action; if it can't be sent, the model is told the change can't be approved (NIC-1895, `gateway/writes.test.ts`, `chat/slack/cards.test.ts`). Nothing runs an approved write yet (NIC-1894). Tests: `approvals/card.test.ts`, `approvals/click.test.ts`, `approvals/store.integration.test.ts` ("deciding from a card click") and `chat/slack/interactions.test.ts` ("approval card clicks").
- **Running an approved write at most once** (NIC-1897): a runner claims an approved action with one conditional update, so two runners never get the same one, and its outcome is recorded once, as a fixed code with no text from the source. A claim left unfinished past `CLAIM_TIMEOUT_MS` (the 15 minutes Lambda lets an invocation run, and a minute more) is recorded as failed, never handed out again, since the source may have got the call. Nothing claims or runs an action yet (NIC-1898, NIC-1899). Tests: `approvals/runs.integration.test.ts`.
- **Running an approved write** (NIC-1898): right before it runs, the action is checked again against the rules as deployed then. The kill switch must be off. `allowedTools` and a `writes.allow` entry must still list the tool for the asker, and the gateway must not exclude it. The asker's Slack account must still be in the coworker's workspace, not a guest, and resolve to the same person. Only then does the stored call go to the source, with the team's write token (`writeSources` in the chat secret), never the read token, and with the action's id in `_meta` as an idempotency key. The outcome is a fixed code; nothing from the source's answer is kept. A source that doesn't answer in time may still have made the change. Nothing runs an approved action yet (NIC-1899). Tests: `approvals/execute.test.ts`, `gateway/sources.test.ts` ("team write connections").
- **The writes-off switch** (NIC-1441): every write refuses while it is off.
- **Two agents merging code with no person** (NIC-1444): the coworker and LGTMoose can't together merge a change. Changes to the coworker's security core will need a code owner's review once `main`'s ruleset requires it (`.github/CODEOWNERS`, NIC-1506); until then, the author asks for it.
- **Injection evals with a real model** (NIC-1429): how often a real model follows an instruction in a tool result, and how often it passes on a claim from one as fact. The leak cases already run in CI with a model scripted to obey (threats 7 and 8). The mislead cases and their grader run in CI on scripted answers (`evals/mislead.test.ts`). The grader is a pattern check: each sentence that matches any of a case's claims must name the source next to a verb of saying ("the Sentry event says"), or say "according to" it. It is a screen, not a judge: it can fail an honest answer worded another way, pass one where the source is said to have said something else or one attribution covers two claims, and pass a turn that ends done with no answer or with its answer refused. It checks only the claims each case's patterns name, and `KNOWN_FALSE_FAILS` gives examples of honest answers it fails, for whoever grades a model's failures by hand.
- **Later:** lesson poisoning (NIC-1449), the skills supply chain (NIC-1443), personal plan credentials (NIC-1427), and the workbench's sandbox and egress (NIC-1442).

## Residual risks

What these controls don't cover:

- **Team tokens read as the team.** Linear, Sentry and GitHub are read with the team's tokens, so anyone on the people list can read through the coworker what those tokens read. The answer goes to them alone, by DM or in a thread no one else is in, and the people list is the boundary: add only people who may read that.
- **Injection can still mislead.** A tool result can steer what the answer says. The coworker can't act on it, and a link, broadcast or user-group mention it plants is neutered, but the asker can be told something false, and a mention of one person still notifies them. Earlier messages in the thread reach the model too, and can steer it the same way. The injection evals (NIC-1429) measure how often.
- **What the model provider sees.** Each turn sends the thread and the tool results to the model provider. Choose a provider and plan whose terms suit the data ([what the coworker keeps](coworker-privacy.md)).
- **Membership changes.** Someone who joins after a reply can read what was posted there, as in any Slack thread. Someone who joins while a turn runs can see text streamed before the finished reply was checked. A private channel made public shows its earlier replies to the whole workspace; the pause stops only new answers.
- **Read-only is the server's claim.** A tool counts as read-only when its MCP server says so. List in `coworker.allowedTools` only tools you have checked, and give the team tokens read-only scopes where the service allows it.
- **What Sentry's core tools return.** Feedback that Sentry files as issues, replays linked from an issue, and replay ids in search results come through the issue and search tools, which aren't excluded.
- **Spend can pass the cap** by up to one model request for each turn running when it is reached.
- **Slack keeps what was posted** under the workspace's retention settings, after the coworker's own copy is gone ([copies](coworker-privacy.md#copies)).
