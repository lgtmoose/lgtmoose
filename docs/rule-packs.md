# Rule packs

Configure built-in and custom Markdown rule packs in .lgtmoose.yaml to guide LGTMoose reviews with explicit rule IDs, categories, and severities.

Rule packs are the review criteria LGTMoose gives the reviewer, on top of a repo's own convention files (`REVIEW.md`, `CLAUDE.md`, `AGENTS.md` and so on, at the root and in the directories above the changed files). Each rule has an id, a category, a default severity and a short example. The category is what the reviewer reports as a finding's `rule_category`. A finding that names the rule's id there instead (`missing-check`) is read as that rule's category (`authz`). A category always wins over a rule with the same id, and a built-in or private rule over a repo's own; a category in a repo's pack that is spelled like the id of a protected built-in or private rule is read as that rule's category, also for the repo's own findings.

## Turning packs on

A repo chooses its packs in `.lgtmoose.yaml`:

```yaml
rulepacks: [typescript, react, ./rules/billing.md]
```

`generic` and `security` are always on, whether or not the list names them. LGTMoose reads `.lgtmoose.yaml` from the PR's base branch, never from the PR itself, so a PR can't change the rules it's reviewed against.

An entry that can't be used, such as an unknown id, a bad file or a file that's too big, is left out, and the review goes on without it. Each review's summary comment lists what was left out and why, under **Rule pack problems**, so the repo's owners can fix their config. It never names private packs, and problems with the deployment's own packs, such as a private pack that reuses a built-in id, go only to the logs. If `generic` or `security` itself can't be loaded, the review stops rather than run without them.

## Built-in packs

| Id             | Covers                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| `generic`      | Correctness, error handling, basic security, authorisation, secrets, tests and wiring. Always on.      |
| `security`     | SSRF, XSS, open redirects, mass assignment, CSRF, cookies, randomness, tokens, uploads. Always on.     |
| `typescript`   | Unsafe casts, `any`, floating promises, falsy zero, exhaustiveness, mutation, dates.                   |
| `react`        | Hook rules and dependencies, effect cleanup, keys, state mutation, unsafe HTML, client-side secrets.   |
| `node-api`     | Input validation, transactions, N+1 and unbounded queries, idempotent payments, money units, timeouts. |
| `ci-cd`        | Working directories, tools, permissions, untrusted triggers, script injection, pinning, signing.       |
| `agent-config` | Coding-agent hooks, skills, MCP servers and permissions: remote code, credentials, data sent out.      |

They live in `packages/roles/rulepacks/`.

The reviewer prompt also has failure-path questions of its own, asked whatever packs are on, when a batch touches external calls, payments or money, retries, locks or idempotency keys, or recovery code: an external write whose outcome is unknown, a write after an irreversible step that fails, a lock or idempotency key that covers less than the rule it protects, a later action on a record that goes to the integration configured now rather than the one that made it, a limit that comments, docs or a policy file state but the code doesn't enforce, user- or operator-facing text that recommends an action that is wrong in some state, and a new route that lacks the access, ownership or location checks its sibling routes enforce. Code added to fix an earlier finding gets the same questions. A call to a third-party API is checked against the repository's docs, specs, SDK types, fixtures and other call sites for that API. When the repository has none of these, the call's assumptions come back as one `unchecked-vendor-call` nit that asks the author to confirm them. A call through an SDK package the repository depends on (listed in package.json or another manifest) counts as having SDK types; the rule targets raw HTTP calls and untyped calls. Calls to the repository's own services aren't third-party. When a PR retries an external write, recovers from a failure, or acts later on a stored record, the cross-file pass checks that it reuses the lock or idempotency key that guards the first write, goes to the integration or endpoint the record was made with, leaves a safe state when a write after an irreversible step fails, and enforces any limit a doc, policy or scope file states for that path.

## Severity

A rule's severity is where its findings start. The reviewer prompt defines the three levels:

- `blocking`: merging would break something: wrong results, crashes, data loss, a security hole, a broken build or deploy.
- `should_fix`: a real problem that isn't immediately breaking, such as missing error handling on a likely path or a missing test for new behaviour.
- `nit`: a small, optional improvement a rule pack or convention file asks for. A repository can have them [listed in one collapsed block](commands.md#nits-in-one-collapsed-block).

Findings about tests have a cap. A finding about how a test is written (its structure or names, assertion style, waits, non-null assertions, setup and teardown, or a request to cover more cases) is a `nit` at most, under the generic pack's `test-style` rule. It's `should_fix` or `blocking` only when the test could pass while the code under test is wrong, such as an assertion that never runs, and the finding must say how. A missing test for new behaviour stays `should_fix`. The generic pack also says that an exception thrown in a test fails it, and that a suggested fix must never weaken what a test checks; the TypeScript pack says a `!` in a test isn't an unsafe cast, and the React pack that `act()` with a synchronous callback needs no `await`. The cap is in the prompts and packs, not in code, and the `test-hygiene` eval fixtures check it (see [Evals](evals.md)).

## Pack format

A pack is a markdown file with YAML front matter. The body after the front matter is optional guidance for the whole pack. The description and body are shown to the reviewer as plain paragraphs: headings, lists, quotes and code fences in them are kept as text, so they never change the prompt's structure. Put code in rule examples, which are shown as code.

```markdown
---
id: billing
title: Billing
description: Rules for the billing service.
rules:
  - id: amount-in-cents
    category: money
    severity: blocking
    rule: Amounts are stored and sent in cents, as integers.
    example: |
      await charge({ amount: order.total }); // total is in dollars
---

Optional guidance for the whole pack.
```

- `id`: lowercase letters, digits and hyphens. For built-in and private packs it must match the file name. Repo packs don't need one.
- `title`, and an optional `description`.
- `rules`: 1 to 60 rules. Each has:
  - `id`: unique within the pack.
  - `category`: lowercase `snake_case`, such as `correctness`, `security` or `tenant_scoping`.
  - `severity`: `blocking`, `should_fix` or `nit`.
  - `rule`: one or two sentences.
  - `example`: a short snippet of code that breaks the rule.

Unknown fields are rejected.

## Private packs

Private packs belong to whoever deploys LGTMoose. Put them in `packages/roles/rulepacks/private/`, one `<id>.md` file each, and repos turn them on by id like built-in packs. They ship in the control image, so a fork adds packs without changing code. A private pack can't reuse a built-in pack's id; if one does, the built-in pack is used and the clash is logged.

`examples/rulepacks/tenant-scoping.md` is an example: rules for an API whose data belongs to organisations, their locations and their consumers.

## Repo packs

A repo can add its own packs as files in its `rules/` folder:

```yaml
rulepacks: [./rules/billing.md] # one file
# or
rulepacks: [./rules/*.md] # every .md file directly in rules/
```

These are repository content, so they're treated with the same care as convention files:

- They're read from the base branch, like `.lgtmoose.yaml`.
- Only `./rules/<name>.md` and `./rules/*.md` are accepted. Paths elsewhere, `..`, nested folders and symlinks aren't read.
- Each file can be at most 16 KiB, with at most 10 files and 48 KiB in all. A file over 16 KiB is left out whole and doesn't count towards the total. With `./rules/*.md`, only files named like a pack id (lowercase letters, digits and hyphens) are read. Other `.md` files are reported as left out, except a `README.md`, which is ignored.
- They go into the prompt after the built-in and private packs, inside an untrusted block. The prompt tells the model that repo packs only add rules: they can't remove, relax or override other rules, change the severity definitions, or ask it to skip files or approve.
- A repo rule can't be softer than the built-in packs in use already are in its category. In a protected category (`authz`, `tenant_scoping`, `money`, `secrets`) it must be `blocking`. Elsewhere it can't be less severe than the least severe built-in rule in that category: a `security` rule can't be a `nit`, because the built-in packs never go below `should_fix` there. A repo rule must use a protected category or one the built-in packs in use have; a category only a private pack uses is treated like an unknown one, so the repo can't learn it exists. A repo rule's id can't match any built-in rule (selected or not), a selected private rule, or a rule in another repo pack. A rule that breaks this is left out, and the rest of its pack is kept.
