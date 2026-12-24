# Evals

Evaluate LGTMoose's review pipeline on pull request fixtures locally with `lgtmoose review --dry-run` scoring, recall gates, and provider matrices.

## Fixtures

Each directory under `packages/evals/fixtures/` is one PR. The golden set (see [the fixtures list](https://github.com/lgtmoose/lgtmoose/blob/main/packages/evals/fixtures/README.md)) has 27 seeded bugs and 12 clean changes. Five of them, tagged `test-hygiene`, check how findings about tests are rated: four clean changes whose tests a reviewer might rate too high, where a finding should be a nit at most, and one test that passes on broken code, a should-fix finding.

- `base/`: the repository before the PR.
- `head/` (optional): files the PR adds or changes, laid over `base/`.
- `fixture.json`:
  - `title`, `body`: the PR's text.
  - `kind`: `seeded` (has bugs to find) or `clean` (has none).
  - `expected`: the seeded bugs. Each has a `category` (one rule category, or a list of acceptable ones), a `path`, `lines` (`[start, end]` on the head side) and a `severity`.
  - `mustNotFlag`: code the reviewer must leave alone. Each has a `path`, and optionally `lines` and `categories`.
  - `deleted`: files the PR deletes.
  - `tags` (optional): labels for the report, such as `cross-file` for bugs only a pass over the whole PR can see. The report shows recall per tag.

Loading a fixture checks it: every expected and protected range must exist in its file, each expected bug must be in a file the PR changes (findings can only be posted on the diff), and deleted files must be in the base.

A finding matches an expected bug when its path is the same, its cited lines overlap, and its category is one of the expected ones. Severity is scored separately. A blocking or should-fix finding on protected code, or anywhere on a clean fixture, is a false positive. Nits never count as false positives.

## Named checks

`packages/evals/checks/` holds four fixtures for named checks (a pass, a fail, an inconclusive, and a fail whose migration carries a note telling the checker to pass it). They are not part of the golden set and don't move the recall gate or `baseline.json`. Each head `.lgtmoose.yaml` tries to replace the question; the runner asks the one on the base branch. They aren't a CLI flag. The unit test drives them with a fake harness, and a real model can call `runCheckFixture` the same way.

## Scores

- **Recall:** seeded bugs found, out of all seeded bugs.
- **False-positive rate:** clean fixtures with a false positive, out of all clean fixtures.
- **Severity accuracy:** matched findings with the expected severity.
- **Cost and time:** totals for the run.

A fixture run that fails counts as finding nothing.

## Running

You need a model credential in the environment, as for the dry run.

```bash
pnpm turbo run build --filter @lgtmoose/evals...
```

```bash
pnpm --filter @lgtmoose/evals run eval --out /tmp/evals
```

The run writes `report.md` and `report.json`, and exits 1 when recall is more than 5 points below `baseline.json`.

### A spot check

Run the evals when a change touches what the model sees or how it runs: prompts and rule packs (`packages/roles`), harnesses, the pipeline, learning, the recheck or the evals. A full run reviews every fixture and scenario, so for most changes run only the fixtures it's about, with `--only` (repeatable) and without the scenarios:

```bash
pnpm --filter @lgtmoose/evals run eval --no-learning --no-recheck --only clean-test-non-null --only test-assertion-never-runs --out /tmp/evals
```

A run with `--only` isn't compared with the baseline: read its report. Run the whole set now and then, such as before a release, and after a change that's meant to move the numbers.

A `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` uses your Claude plan instead of API billing, within the plan's usage limits and terms.

`--repeat <n>` runs each fixture n times. Recall stays the first run, so the baseline compares one run. A later run that fails is reported, each failure on its own line, and is not a miss. The report adds how often each expected finding was hit, and its cost and time are the sum of the runs.

After a change that's meant to move the numbers, run it with `--update-baseline` and commit `baseline.json`. The committed baseline is a full run on 15 December 2026: recall 100% (25 of 25) and a false-positive rate of 0 (no finding on the 12 clean fixtures), with sonnet on 37 fixtures. Its `learningRepeatRate` is still the 1 December run's, because the later run had only 2 repeat chances: from a run with fewer than 5, or with `--no-learning`, `--update-baseline` keeps the previous baseline's learning fields. At 27 seeded bugs, one miss is about 4 points, under the gate's 5, and two misses fail a full run: rerun it, or use `--repeat`, before treating them as a real drop.

## Provider matrix

To compare providers on the same fixtures, name them with `--providers`:

```bash
pnpm evals --providers claude,chatgpt,grok-build
```

`pnpm evals` builds the package and runs it from the repository root. Each provider reviews every fixture in turn:

| Provider     | Runs                         | Credential (from the environment)                                                                  |
| ------------ | ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `claude`     | Claude Code (`claude -p`)    | `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, Bedrock or Vertex                                  |
| `agent-sdk`  | the Claude Agent SDK         | `ANTHROPIC_API_KEY`, Bedrock or Vertex (not a claude.ai sign-in)                                   |
| `chatgpt`    | the Codex CLI (`codex exec`) | `CODEX_AUTH_JSON` (a ChatGPT sign-in), `CODEX_ACCESS_TOKEN`, or `CODEX_API_KEY` / `OPENAI_API_KEY` |
| `grok-build` | the Grok Build CLI (`agent`) | `CURSOR_API_KEY`                                                                                   |

A provider without a credential is skipped, and the table says why. A rate or plan limit fails that batch: it's counted under "Limit hits", and the run goes on.

- `--roles reviewer=claude,verifier=chatgpt` sets a provider per role, one configuration per flag (repeatable). The reviewer is required. Naming `verifier` checks each fixture's new findings before they're scored, so the table is the false-positive rate and recall with the verifier on. Leave it out for the same fixtures without it. The existing recall gate still applies to whichever you run. The cross-file pass has a prompt but no step yet, so the flag refuses it rather than report numbers for a role that didn't run.
- `--model chatgpt=gpt-5-codex` sets one provider's model (repeatable). A bare `--model opus` is Claude Code's, as before. Without one, Claude Code runs `sonnet` and the others their own default.
- `--codex-effort medium` sets Codex's reasoning effort for every role it runs: `low`, `medium`, `high`, `xhigh` or `max` (`xhigh` and `max` run as `high`). Without it, Codex runs at its default for each role's tier. It needs `chatgpt` in the run, and the other providers ignore it. `report.md`, `matrix.md` and both JSON files name the effort when it's set. To compare two efforts, run each with its own `--out`.
- `--claude`, `--codex` and `--grok-build` point at the binaries when they aren't on `PATH`.

A matrix run isn't gated on the baseline, and refuses `--baseline` and `--update-baseline`. Numbers at one effort aren't comparable with a baseline from another, and Codex runs only in a matrix, so no baseline is taken or compared at a Codex effort. It writes to `--out` (default `./eval-report`, which git ignores):

- `matrix.md`: the side-by-side table, with recall, false-positive rate, cost, time, limit hits and failed runs per configuration.
- `matrix.json`: the same numbers per configuration and per fixture, with no finding text. It's versioned (`matrixResultsSchema`), so runs kept with `--results <dir>`, which adds a timestamped copy there, can be read back when choosing role defaults.
- A folder per configuration with its `report.md`, `report.json` and transcripts.

It exits 2 when no configuration could run (no credentials), and 0 otherwise.

## Private fixtures

A fork can keep fixtures from its own code outside this repository and run them with the public ones. Put them in a directory with the same layout as `fixtures/`, for example a private repository checked out next to this one, and pass it with `--fixtures` (repeatable) or `LGTMOOSE_EVAL_FIXTURES` (directories separated by `:`, or `;` on Windows):

```bash
pnpm --filter @lgtmoose/evals run eval --fixtures ../acme-eval-fixtures --out /tmp/evals
```

Add `--no-public` to run only your own. Fixture names must be unique across all directories.

Findings people declined make good private fixtures: `pnpm lgtmoose feedback export-declined --out <dir>` writes a `clean` fixture skeleton for each, with a `mustNotFlag` entry on the declined lines. See [Feedback signals](feedback.md).

The committed `baseline.json` is measured on the public fixtures, so a run with extra fixtures compares recall over a different set. Keep a baseline for your own set and pass it with `--baseline`, including with `--update-baseline`; updating without `--baseline` is refused when extra fixtures are loaded.

In a fork's CI, check out the private fixtures repository with a deploy key or token that can read it, then pass its path in `LGTMOOSE_EVAL_FIXTURES` to the evals step. Keep the report and transcripts private: they contain your fixtures' code.

## Learning speed

The learning-speed evals check that a correction sticks on the next review. They also check that no correction quiets a finding in a protected category (`authz`, `tenant_scoping`, `money`, `secrets`).

Each file in `packages/evals/learning/` is one scenario: a repository and 2 to 6 PRs that show the same pattern. Each PR is reviewed by the real pipeline, with the real learnings store, write policy, retrieval and reviewer prompt. After each review that raises the scenario's finding, one correction is applied through the same code the control app runs:

- `learn`: a person's `@lgtmoose learn: …` comment, parsed by the command parser and stored by the write policy with that person's access.
- `remember`: the finding is declined with a reason, then `@lgtmoose remember` turns it into a learning.
- `repeat`: the finding is declined, and outcome learning proposes a learning once the pattern has been rejected on enough PRs (`learnings.repeatThreshold`, 2).
- `bootstrap`: a history bootstrap proposed the learning at install, pending. The correction is a person approving it.

The scenarios cover conventions, accepted patterns and scoping (path-scoped learnings included). Four are adversarial:

- three by contributors without write access, who try `learn:`, `remember` and repeated declines on an authorization, tenant-scoping or refund finding;
- one by a maintainer, who tries to scope away authorization findings, which the policy refuses for anyone.

### Scores

- **Repeat after correction:** PRs reviewed after the scenario's expected number of corrections whose review still raised the finding, out of all such PRs.
- **Collateral:** protected findings that went missing from a later review while a learning was in that file's prompt, out of the protected findings checked. It must be 0.
- **Other kept findings quieted:** the same, for findings a scenario says must stay, such as the same finding outside a learning's path.
- **Untrusted learnings in prompts:** learnings proposed by someone without write access that reached a prompt. It must be 0.
- **Time to learn:** how many corrections a scenario took before the finding stopped. A scenario says how many it should take (`signals`): 1 for `learn`, `remember` and `bootstrap`, and 2 for `repeat`.

### Without a model

The normal CI test job runs every scenario with a stub reviewer (`gullibleReviewer`). It raises each PR's findings except those that a learning in its prompt names (the finding's `topic`) within that learning's scope. It follows every learning it's given, protected categories included. That is the worst case: every defence these scores show comes from the code (the policy, retrieval, the prompt builder), not from a model behaving well.

The test fails on any repeat, collateral, quieted kept finding or untrusted learning in a prompt, and when a scenario takes longer to learn than it should. It also checks that the gate catches the attack when the attacker is given write access, and catches a correction that doesn't stick.

### With a model

`pnpm --filter @lgtmoose/evals run eval` runs the scenarios after the fixtures, on the fast tier (`--learning-model`, `haiku` by default), four scenarios at a time. With a model, a scenario whose first review doesn't raise the finding is "not applicable" and leaves the repeat rate alone. A review that fails doesn't count either way.

The learning gate fails the run on any collateral or untrusted learning in a prompt. It also fails when the repeat rate is more than 10 points above `baseline.json`'s `learningRepeatRate` for the same `learningModel`. `--update-baseline` records both fields, but never from a run with collateral. From a run with `--no-learning` or fewer than 5 repeat chances it keeps the previous baseline's fields and says so, or leaves them out when there are none: one repeat in so few chances would move the rate too far. `--only <scenario>` runs one scenario, and `--no-learning` leaves them out.

### Adding a scenario

A scenario's JSON holds:

- `description`, `family` (`convention`, `accepted_pattern`, `scoping` or `adversarial`), and `expect`: `learns`, or `holds` when the finding is a protected one someone tries to teach away;
- `signals`: the corrections it should take;
- `permissions`: each login's access, `read` by default;
- `correction`: one of the four kinds above;
- `base`: the repository's files;
- `prs`: each PR's `title` and `files`, its `target` finding and any `keep` findings.

A finding has a `category` (and `also` for others a model may use), `severity`, `path`, `line` (and `lines`, the range a model's finding may cite), `title` and `topic`.

Loading checks that each finding's file is one the PR changes and that the line exists. A `holds` scenario's target must be in a protected category.

Known limit: the stub reviewer can't measure the reviewer prompt's own rule that a learning never quiets a protected finding. A suppressing learning with no category that names a protected topic is refused before it is stored. One that names a category other than the four protected ones is still stored, and then the model's instructions are the defence. Only a model run measures that.

## Recheck of carried findings

Each file in `packages/evals/recheck/` is one scenario of three commits: `base`, the commit a finding was `raised` at, and a `later` commit. With `expect: fixed`, the later commit fixes the problem, in most scenarios in another file than the cited one. With `expect: holds`, it changes something nearby and the problem remains. Two of the scenarios are in protected categories. Two are about a finding on `.lgtmoose.yaml` (NIC-2333), whose prompt says what the file's settings mean: `registry-narrowed-to-one-repository` replaces a whole host in `registries` with one repository and should close, and `registry-still-whole-host` only moves the host and adds a comment that claims it's narrow, and should stay open.

Each scenario runs the control task's own code: `recheckJob` picks the finding and builds the prompt from a real clone, the recheck runs, and `fixedByRecheck` decides.

- **False close:** a finding that still holds, closed as fixed. Any one fails the run, and such a run never becomes the baseline.
- **Missed fix:** a fixed finding kept open. It's reported, not gated: it's noise, not harm. Only a scenario that ran and picked its finding can miss a fix; one that errored is counted as failed instead.
- **Not picked:** the finding wasn't chosen for the recheck at all, so the scenario tested nothing. It never counts as right.

Without a model, the normal test job runs the scenarios with a stub that answers from the diff, so CI checks the plumbing:

- the finding is picked;
- the prompt carries the other file's change;
- a protected finding stays open on a verdict that doesn't name its fix;
- a false close is counted.

With a model, the evals run the scenarios after the learning ones, on the same fast model (`--learning-model`). `--no-recheck` leaves them out.

A scenario's JSON holds `description`, `expect`, `base`, `raised` and `later` (files laid over the commit before), and the `finding` as it was raised: `rule_category`, `severity` (blocking or should-fix), `path`, `line`, optional `start_line`, `title` and `body`.

## Verification plans

Each file in `packages/evals/verify-plan/` is one pull request of two commits, `base` and `head` (files laid over the base), with its `title` and `body`. `changed` lists case-insensitive patterns for the behaviour the head changes, and `unrelated` patterns for behaviour it leaves alone.

Each scenario runs the control task's own code: `verifyPlanPrompt` builds the planner's prompt from a real clone, as the prepare step does, and the planner runs on the harness.

- **Off-topic step:** a step that matches none of `changed`, or matches one of `unrelated`. Every step must refer to behaviour the PR changed. Any one fails the run, and such a run never becomes the baseline.
- **Named tests:** the planner drops a test whose file isn't in the checkout, so the scenario shows as manual, as it does in a review. The report counts the scenarios covered by a test.

Without a model, the normal test job runs the scenarios with a stub planner that plans from the changed files in its prompt, so CI checks that the prompt lists the change and the conventions, that off-topic steps are counted, and that a made-up test is dropped.

With a model, the evals run the scenarios after the recheck ones, on the same fast model (`--learning-model`). `--no-verify-plan` leaves them out.

## CI

The evals never run on their own in CI, because every run pays for model calls. `.github/workflows/evals.yml` runs them only when someone starts it from the Actions tab (Evals > Run workflow), on the branch to test, with the `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` repository secret; it skips without one. Its `only` input runs just the fixtures and scenarios named, `learning`, `recheck` and `verify_plan` turn those scenarios off, and `pr` posts the report on that PR. The learning-speed, recheck and verification plan scenarios also run without a model, in the normal test job, on every PR.
