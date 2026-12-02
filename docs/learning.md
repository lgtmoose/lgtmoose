# Learning

LGTMoose learns from your team: what it may accept, how your code is scoped and which conventions hold. Learnings are stored in the deployment's database, scoped to an org, a repository or paths in a repository, and the relevant ones are added to each review's prompt.

Memory writes are the main way an attacker could steer a reviewer, so who may write a learning is enforced in code, not in the prompt.

## Where learnings come from

- **`@lgtmoose learn: <text>`** in a PR comment. Tags narrow or widen it: `[path <glob>]`, `[org]`, `[kind <kind>]`, `[category <name>]`. See [Commands](commands.md).
- **The repository's review history.** A bootstrap reads past code review comments and proposes the team's rules. They are always pending until a person approves them. See [Starting with your history](#starting-with-your-history).
- **A declined finding.** When a person declines a finding in a reply and the reply judge sees a general rule in their reason, it proposes a learning on their behalf. When it sees no rule, it offers one line instead: reply `@lgtmoose remember` in the thread to stop raising findings like it in this repository.
- **Repeated rejections.** See [Learning from outcomes](#learning-from-outcomes).

Kinds are `accepted_pattern`, `correction`, `convention` and `scoping`. A `learn:` comment is a repo-wide `convention` unless its tags say otherwise.

## The write policy

`@lgtmoose/learnings` enforces it:

- The model, or a comment's text, only proposes a learning: its kind, text, category and scope. Who proposed it, on which PR and comment, and their permission at the time come from GitHub, never from the proposal.
- A repo or path learning is active at once when its author has write access or higher on the repo. An org-wide one needs an owner of the org (the org memberships API), since anyone who creates a repo is admin on it. Anything else waits as `pending`. Approving or forgetting needs the same access.
- A learning that could quiet findings (`accepted_pattern`, `scoping`, `correction`) can't name a protected category: `authz`, `tenant_scoping`, `money` or `secrets`. If it sets no category and its text uses a word for one of those topics (such as authorization, tenant, money, payment, refund, secret, credential or password), it is refused until a category is set. The check looks at the text as written and after redaction, and it ignores characters that only split or restyle a word. A `convention` can mention those words. Naming a category that is not one of the four still stores the learning; that remains a known limit.
- The text is scanned and redacted before it's stored, pending ones included: tokens, keys, credentials in URLs, JWTs, emails, phone and card numbers.
- `@lgtmoose forget <id>` retires a learning. Its row and its `learning_events` history stay.

- One author without write access can have at most `learnings.maxPendingPerAuthor` (5 by default) pending learnings in an org. A new one past that is refused and nothing is stored, so on a public repository one person can't fill the queue. This applies to `learn:` and to learnings proposed from replies; authors whose learnings apply at once aren't limited.

Pending learnings are approved with `@lgtmoose approve <id>` on a PR, or approved (or rejected) on the [dashboard](dashboard.md#approving-and-rejecting-learnings), with the same access rules.

Not built yet: the monthly sync PR that writes learnings into the repository.

## Starting with your history

A new install knows only your conventions files, so its first reviews are its noisiest. Most teams have already written their taste down in past code review comments. A bootstrap turns those comments into learnings, for you to approve before any review uses them.

### Starting one

- **On the dashboard:** open **Learn from history** and choose **Learn from history** next to a repository. You need write access to it. **Read older PRs** carries on below the oldest PR the last bootstrap read.
- **From the CLI, on AWS:**

  ```bash
  lgtmoose learnings bootstrap --repo acme/shop
  ```

  Options are `--prs <n>` (merged PRs to read, 200 by default, 1,000 at most), `--max-cost <usd>` and `--resume`. The command leaves a request in the artifact bucket with your AWS credentials.

`lgtmoose setup` suggests this as its last step. Either way, the reconciler starts the bootstrap on its next run, on the repository's installation. One bootstrap per repository can be waiting or running at a time.

### What it reads

The control task reads the merged PRs, newest first, with the App's installation token. For each one it reads the bodies of submitted reviews and the inline review comments, whole thread by whole thread: a thread's first comment and its replies (GitHub's `in_reply_to_id`).

Only people with write access teach. A comment by one of them is kept when all of these hold:

- its author has write access to the repository now (GitHub doesn't keep who had it when the PR merged). That's any account GitHub calls a user, a machine account with write access included; GitHub Apps' bots are never writers;
- it isn't a command to LGTMoose such as `@lgtmoose learn:`, by the App's handle or an alias. A reply that starts by mentioning someone (a `[bot]`, LGTMoose, someone who wrote in the thread, or any `@name` followed by a comma or colon: `@alice, this is intentional…`) is kept, without the mention. Any other leading `@word` is text, such as a decorator (`@Transactional`), a JSDoc tag (`@deprecated`) or a scoped package (`@types/node`). A reply that mentions a bot (a `[bot]` login, or one that wrote in the thread) is kept as the writer's comment when it says at least three words besides requests, greetings and acknowledgements ("@some-bot generate unit tests" and "@some-bot thanks!" aren't); it carries a rule from one thread only if it also teaches (below). A slash command such as `/ask …` is never kept; a comment counts as one only when the whole comment is a single short line ("/review", "/ask what does this do"), so "/config stays public. The mobile app reads it before login…" is a remark. A clause counts as asking for work when it starts with a request verb and has no finite verb such as "is", "are", "must" or "go" ("Add tests for this" asks; "Address fields are optional…" and "File uploads go through…" state). After an opener such as "please" or "can you", a verb that asks for work on the pull request or from a bot (open, file, track, raise, ask, tag, generate, review, resolve and the like) makes the clause a request even with a reason, and every later clause of the comment is dropped with it: "can you open a follow-up issue, since…" teaches nothing. The bootstrapper is asked for the same stated rule or reason across comments, not the same bare request. A comment by someone with write access that only asks for work or acknowledges ("@copilot please rename this helper", "Done, thanks"), whoever it mentions, isn't kept as theirs. So a bare instruction ("Add a changeset for this package.", "Fix the import order.", also behind a lead-in such as "Nit:", "Also," or "Please,") isn't learned, however often it's repeated, until someone gives a reason ("Add a changeset because we publish from main");
- it's long enough to say something.

A thread counts when such a person replied in it, for example to explain why a review comment doesn't apply. Then the rest of the thread comes too, as **context**: its first comment, whoever wrote it (a person, LGTMoose, or another bot or AI reviewer), and the other replies, including a bot's summary of what it learned. Context shows the model what the reply answered; it is never a source on its own. Its text is cut shorter than a writer's comment, and who wrote it isn't kept. No reviewer's format is parsed and no vendor is named. A context reply that only quotes the repository's guideline files (the `conventions` in its `.lgtmoose.yaml`: at most 20 globs, each inside the repository and with its wildcards in the last segment (one with a wildcard in a folder, such as `docs/**/*.md`, is skipped and logged), and 50 files, any that can't be read left out; by default `CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`, `.cursor/rules/*.mdc`) word for word is left out: reviews read those already. The whole reply is compared, however the files wrap their lines. In a thread no one with write access replied in, only those people's own comments are kept; a bot's comment there is dropped, and so is a reply by someone without write access.

Quoted lines are dropped, the text is redacted like any learning, and any comment the [prompt-injection detector](security.md) flags, context included, is held out and counted.

The comments go in batches to the bootstrapper on the fast tier, in the sandbox. The sandbox has no GitHub token and no checkout. Each comment sits in its own untrusted block, without its author's name. A name the comment's own text mentions stays in it: an `@name` after its opening mention, or one in a code span. A writer's comment is a `review_comment` block, and context a `thread_context` block. A thread is never split between batches; its blocks name their thread, and a writer's reply that teaches names the comment it answers: the thread's first comment, unless the reply starts by mentioning a later reply's author (that reply) or comes just after another writer's comment (that one). A reply by someone without write access is never what a writer's reply answers unless the writer addressed them. The prompt tells the model to take rules only from writers, never to copy a rule or learning from context, and to leave out anything that only restates the guideline files. The answer's schema is strict. Each candidate has a kind, a short text, an optional category and path glob, and the IDs of the comments it rests on. Nothing in it acts.

### What it stores

The post step checks every candidate, in this order:

1. **Its sources.** It must rest on comments of its batch by people with write access: at least two different ones, or one reply in a thread together with the comment that reply answers. One remark is never a rule, and context never counts as a writer's comment. A reply counts on its own only when it teaches: with its mention, greetings, acknowledgements ("Done", "good find") and any clause that asks for work ("can you open an issue…", "generate unit tests", `/ask …`) left out, what's left has at least eight words and a reason or stance, such as "because", "on purpose", "mirrors", "wrong" or a negated verb.
2. **Its context.** A cited context comment must be the comment a cited writer's reply answers, under either rule.
3. **Injection.** Its text must pass the prompt-injection detector.
4. **No reviewer named.** Its text mustn't name an AI code reviewer: a well-known one, or a code reviewer's bot whose comments are in its batch. A batch's bot counts only when its login says it reviews code (a known reviewer's name, a part such as `ai`, `gpt` or `llm`, or a word such as `review`, `reviewer`, `reviews` or `rabbit`, as a whole part of the login, so not `code-review` or `deploy-preview`), so a rule may name a vendor's or an org's bot ("Stripe" though `stripe-bot` commented), and platform bots such as GitHub Actions, Dependabot, Sentry or Linear. A known reviewer is named by its product (`coderabbitai[bot]` is "CodeRabbit"), any other by its whole login (`acme-ai[bot]` is "acme-ai", so a rule may still say "Acme"). A name counts as a word of its own, or as two or three words run together ("code rabbit"); code spans count, paths and file names don't. Names that are also products or words (Gemini, Copilot, Codex, Devin) count only when that bot commented in the batch.
5. **Grounded in the maintainers' words.** Its content words are read in any script (Chinese, Japanese and Korean two characters at a time), in lower case, with common words left out and light stemming. It needs at least three of them, or it's too short to check, and at least 60% must be in the cited writers' comments; the rest may be the model's paraphrase or the cited context's words. The prompt asks the model to reuse the maintainers' own wording and keep their reasons.
6. **No flipped negation.** A negation is "not", "no", "never", "nor", "cannot", "none", "nothing", "nobody", "neither", any "n't" (also without its apostrophe: "dont", "doesnt", "isnt", "cant", "wont", "shouldnt" and the like), "avoid", "skip", "omit", "drop", "stop", "remove", "forbid", "prohibit", "disallow", "refrain" and "without", in any of their forms ("avoids", "skipped", "removed"), the words "nope", "nah" and "nay", and the phrases "bad idea", "-1" and "hard no". A comment that defers what was asked ("in a follow-up", "separate PR", "separately", "later", "out of scope", "next PR", "for now", "another PR", "future PR", "not in this PR", "I'll track", "leaving it", "punt", "defer", "TODO", "after merge", "post-merge", "subsequent", "backlog", "next sprint", "eventually", "down the road", "at some point", "will track", "we'll revisit", "opened an issue", "in a separate ticket", "tech debt" or "tech-debt"; or "tracked in", "tracking in", "opened", "filed" or "see ticket" followed by an issue number (#123), a ticket key in capitals (ENG-512) or any URL; a plain reference such as "see #210" isn't one) counts as negating too, so a bot's suggestion can't be learned from a maintainer putting it off. It's read comment by comment: a cited writer's comment negates when any of its sentences does, quoted text and a contrast's "not" left out. If any cited writer's comment negates, the rule must too, so "cache tokens" can't come from "we never cache tokens". If the rule negates, a cited writer's comment must negate too, with two exceptions: one that rebuts what it answers ("No: we keep ??…", or "No." on its own before a sentence) allows a rule that negates what it rebutted ("Don't replace ?? with ||…"), and a contrast ("use ??, not ||", "we use || here, not ??, because…", "not X but Y") allows "don't use ||". A rebuttal negates too: a comment that opens with "No,", "No:", "Nope,", "No -", "No.", "No 🙂", "Intentional.", "Intentional because…", "By design:", "False positive:" or "Not a bug", or with "Disagree", "Declined", "Declining", "Wontfix", "Won't fix", "Rejected", "I'd keep", "We'll keep" or "Keeping", rejects what it answers, so an affirmative rule can't come from it ("No, we keep ??…" teaches "Don't replace ??…", not "Keep ??…"). "No" is a rebuttal only on its own or before punctuation; "No component imports…" negates as a word. Reading the whole comment is coarse on purpose, because a flipped prohibition is worse than a missed rule. It costs recall: "We never log tokens. Store sessions in Redis because pods restart often." can't teach "Store sessions in Redis", since the comment negates and the rule doesn't.
7. **Not the suggestion it answers.** A rule can't reuse most of a bot's or non-writer's wording, in either direction. If half or more of its content words are in one bot or non-writer comment in the batch, cited or not, in its thread or another (a rule's own sources don't choose what it's compared with), it's refused, whether it negates or not ("it repeats most of the words of a comment by a bot or someone without write access"). The reason: telling which way a bot's comment points, whether it asks for something or asks for it not to be done, proved unreliable across the layouts review bots use (labels, headings, badges, suggestion blocks). So "Don't call the pricing API inside a loop" isn't learned from a bot's "Don't call the pricing API inside this loop", and neither is "Avoid calling the pricing API inside a loop" from a bot's "Avoid calling the pricing API inside this loop". This catches many deferrals and rejections that no word list does ("planned for the v2 checkout", "that belongs in its own ticket"), not all of them. The cost: a maintainer's rejection has to be worded mostly in their own words to be learned. "Don't replace ?? with ||" answering a bot's "Replace ?? with ||" is refused; "Keep nullish coalescing for amounts, because zero is a valid amount" is learned. And a maintainer who only agrees with a bot ("Yes, we always do that because…") doesn't teach the bot's wording. A missed rule is better than a flipped or deferred suggestion stored as one. A rule also mustn't take up what a writer's contrast rejected ("Store the raw token…" from "We store the hash, not the raw token"); what the rule itself sets aside ("instead of raw SQL", "rather than X", "prefer the query builder over raw SQL") doesn't count.
8. **The write policy.** An `accepted_pattern`, `scoping` or `correction` learning can't name a protected category, and one that sets no category is refused when its text uses a word for one of those topics. The text is redacted.
9. **Not a duplicate** of one of the repository's pending or active learnings: the same scope and text, ignoring case, spacing and punctuation.

A plan prepared before this check existed (an older deploy's, version 1) is posted without checks 5 to 7; every other check still applies, and the post step logs it. The other way round, a plan prepared by this version (version 2) and posted after a rollback to an older one fails that bootstrap, which the older post step can't read; run the bootstrap again to fix it.

What's left is stored as **pending**, by `lgtmoose` (permission `system`), with links to the comments it rests on, context included. At most 50 are stored per bootstrap. Nothing is used in a review until someone with write access approves it, one at a time or with **Approve all** on the dashboard, or with `@lgtmoose approve <id>`. The usual access rules apply. Running a bootstrap again, or retrying one, stores nothing twice.

Checks 5 to 7 are cheap word-overlap guards, not understanding. They catch a rule that leans on someone else's words, and a flipped negation such as "not", "never" or "avoid". They don't catch a rule that swaps what's preferred ("prefer X over Y" from "prefer Y over X"), moves an "only", turns a double negation around ("don't skip X" from "never call X"), or misses a maintainer's point some other way. The person who approves each learning is the check on its meaning: everything a bootstrap proposes stays pending until then.

Some learnings are made without a model, from files on the default branch:

- **A lint or format config** (ESLint, Biome, Prettier, Ruff, golangci-lint, RuboCop) becomes a `scoping` learning on style: don't raise what the tool already enforces.
- **CODEOWNERS** becomes a `convention` that lists the paths with their own owners. No one's handle is copied.

### What it costs

Each batch is one fast-tier model call on up to 60 comments and 30,000 characters, context included: a writer's comment is cut at 1,500 characters, a context comment at 1,000 once its `<details>` blocks (a bot's collapsed analysis and prompts) and HTML comments are left out, and a thread at 12 comments: its first comment, its writers' comments with what each answers, then its newest other comments. A bootstrap runs as many batches as fit under `learnings.bootstrapMaxCostUsd` (5 USD by default), or the lower cap a request asks for, and stops at a PR boundary. Its batches are reserved and settled in the [spend ledger](costs.md#spend-caps) like a review's, under the repository's and the deployment's monthly caps. No PR's caps apply to it. The dashboard shows each bootstrap's PRs, comments, proposals, cost, and whether a cap stopped it.

## Learning from outcomes

LGTMoose doesn't wait for someone to write `learn:` (NIC-1081). What people do with its findings teaches it too, within the same write policy:

- **Repeated rejections.** When findings of one rule category about the same thing (their titles' key nouns overlap, as the fingerprint's fuzzy match measures it) are declined, disputed or 👎'd on `learnings.repeatThreshold` pull requests of a repository (2 by default), LGTMoose proposes a repo-wide `scoping` learning not to raise them. Its text is written in plain code from the findings and quotes the people's reasons; no model writes it. It's active at once only when every person who rejected one has write access on the repository, and pending otherwise. A protected category (`authz`, `tenant_scoping`, `money`, `secrets`) never gets one, and a pattern that already has a pending or active learning isn't proposed again. Declines and disputes count as the post step settles them, an `ignore` as it happens, and 👎 as the reconciler reads reactions.
- **`@lgtmoose remember`.** In a declined finding's thread, it makes the same kind of learning from that finding and the reason it was declined with, as the commenter's: active with write access, pending otherwise, refused for a protected category. Bots can't use it, trusted ones included.
- **Reinforcement.** The learnings in a batch's prompt are recorded with the findings it raised. When one of those findings is fixed, each of its learnings gets a hit and a `reinforced` event.
- **Not followed.** When a finding is rejected though a learning of its category was in its prompt, that learning gets a `not_followed` event. The dashboard lists active learnings that weren't followed, for a person to sharpen or retire.
- **Visible.** A review's summary says which learnings its prompts had ("Applied 3 learnings: …", with their IDs). The dashboard's Learnings page shows what was learned in the last 7 days.

```ts
// lgtmoose.config.ts
learnings: { repeatThreshold: 2 },
```

None of this changes a finding by itself: learnings stay prompt context only.

## Retrieval: learnings in reviews

The prepare step (the control task) picks each batch's learnings; the sandbox only sees their text in its prompt.

1. **Scope.** Active learnings of the PR's org: org-wide ones, and the PR's repo's whose path glob (if any) matches one of the batch's files.
2. **Rank.** With `learnings.embeddings` set to `bedrock` (Titan Text Embeddings v2 in the deployment's account) or `openai` (its embeddings API, with the key in `lgtmoose/embeddings/openai`), learnings and the batch's diff are embedded and ranked by pgvector cosine distance. A learning is embedded the first time it's ranked with a model, and the model is stored with the vector, so changing provider re-embeds rather than comparing unlike vectors. With `none` (the default), or when the provider fails, learnings are ranked by shared keywords, with no network call.
3. **Prompt.** The top 15 go in the batch's prompt after the PR and before the diff, each in an untrusted block. The prompt says a learning can't relax the rules or their severities, and never quiets a protected-category finding. Learnings are context only: no code drops or downgrades a finding because of one.
4. **Use.** Each learning put in a prompt has `hits` counted and `last_used_at` set. The reconciler retires active learnings unused for 90 days, with a `retired` event by `lgtmoose` (permission `system`), so their history stays.

The embeddings provider receives learning text and batch diffs. Only the control task can reach it: its role gets `bedrock:InvokeModel` on the one Titan model, or read access to the OpenAI key's secret. Sandbox roles get neither. `learningsForPullRequest` lists the learnings that apply to a PR, for the `learnings` command.
