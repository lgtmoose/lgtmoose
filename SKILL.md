---
name: lgtmoose
description: Inspect LGTMoose PR review findings, decisions, and verification plans, acknowledge or decline findings, and review a local branch or a PR without posting, from coding agents.
---

# LGTMoose coding-agent skill

Use this guide when working on a pull request reviewed by [LGTMoose](https://github.com/lgtmoose/lgtmoose), or when checking LGTMoose locally before pushing.

## Prerequisites

- Repository checkout or installed `lgtmoose` CLI (`pnpm lgtmoose ...`).
- GitHub token from `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`:
  - Read findings, runs, and plans: org member with repository read access (classic `read:org`, `gh auth token`, or fine-grained token with org Members read).
  - Acknowledge or decline findings (`findings ack`): repository write access (`gh auth token` or classic token with `repo`/`public_repo`).
- Dashboard API target from `--url <url>`, `LGTMOOSE_DASHBOARD_URL`, or the deployed `Lgtmoose-Dashboard` stack (for Docker Compose, the local dashboard URL such as `http://localhost:<port>`).

## Core coding-agent commands

### 1. Read open findings (`--format md` and `--gate`)

Fetch open findings and the PR's latest decision in agent-ready Markdown (same formatter as the dashboard's **Copy for agent**):

```bash
pnpm lgtmoose findings owner/repo#123
pnpm lgtmoose findings owner/repo#123 --format md --gate
pnpm lgtmoose findings owner/repo#123 --format md --gate --wait --head "$(git rev-parse HEAD)"
pnpm lgtmoose findings owner/repo#123 --format json
```

Exit codes with `--gate`:

- `0`: Latest decision at the PR's current head commit approves merge.
- `2`: Open `blocking` or `should_fix` findings still hold merge.
- `1`: Missing decision, stale decision from an earlier commit, incomplete review with no blocking/should-fix findings, a pull request that only waits for a person's approval (`gate.human_approval`), or shadow mode.

After a push, add `--wait` instead of writing a polling loop: it asks until the head has a decision, then prints and exits as above. Pass the commit you pushed with `--head "$(git rev-parse HEAD)"` (run `git` in that checkout): GitHub can still give the old head for some seconds, and its old decision would count. `--timeout <minutes>` is 30 by default. With `--wait`:

- `1` also covers a review that failed or waits for a person (a label, a trigger, a credential, a cap), or a pull request that's closed, merged, not found or not readable with your token: it returns at once, and stderr says why. Don't run it again until that's cleared.
- `3`: the time was up before a decision. Run it again, or check `pnpm lgtmoose runs owner/repo#123`.
- `130`: cancelled.

### 2. Mark findings fixed or decline them

After fixing an issue on a diff line (or deciding an item is intentional):

```bash
pnpm lgtmoose findings ack <finding-uuid> fixed
pnpm lgtmoose findings ack <finding-uuid> declined --reason "Intentional: bounded by upstream check"
```

On a deployment with several tenants, such as LGTMoose Cloud, add `--org <login>` to both: the repository's owner. Any other deployment refuses the option. The commands `findings --format md` prints already have it where it's needed.

- `fixed` marks the finding for priority recheck on the next review run; it closes once verified absent on the PR.
- `declined --reason "<why>"` closes the finding immediately (PR authors cannot decline `blocking` or protected-category findings).

### 3. Read the PR's review runs and verification plan

Inspect run statuses, completeness, holds, and providers used:

```bash
pnpm lgtmoose runs owner/repo#123
```

Fetch the generated verification plan for the PR head (when `verify_plan` is enabled in `.lgtmoose.yaml`):

```bash
pnpm lgtmoose plan owner/repo#123 --format md
```

### 4. Review your branch before opening a pull request

Commit first: only committed changes are reviewed, from the merge base with the base branch. No GitHub token is needed, only a Claude Code credential in the environment.

```bash
pnpm lgtmoose review --local --dir /path/to/checkout --json
pnpm lgtmoose review --local --dir /path/to/checkout --base origin/main
```

`--dir` is the checkout to review; leave it out when the command runs in it (`pnpm lgtmoose` runs in the LGTMoose repository). `local.uncommittedFiles` in the JSON counts files whose changes weren't reviewed. The result is advice: it's never recorded and never counts for the pull request's gate.

### 5. Dry-run a pull request's review

Review an open pull request locally without posting comments to GitHub:

```bash
pnpm lgtmoose review owner/repo#123 --dry-run
pnpm lgtmoose review https://github.com/owner/repo/pull/123 --dry-run --json
```

Useful flags, for both:

- `--json`: Structured findings, decision, and summary JSON output.
- `--model <name>`: Reviewer model passed to Claude Code (default: `sonnet`).
- `--timeout <minutes>`: Per-batch timeout after setup (default: `15`).
- `--transcripts <dir>`: Save run transcripts to a specific directory.

Exit codes, for both: `0` when the review is complete, whatever it found (read `decision` for that), `2` when incomplete (a batch failed or changed code/lockfiles were skipped), `1` on errors.

## PR comment commands

In a pull request comment or inline review thread (using the App's handle, e.g. `@lgtmoose` when configured in `commandAliases`):

- `@lgtmoose review`: Request a review of the head. After fixes, push or use this: it reads only the changes.
- `@lgtmoose full review`: Review the whole PR again. Don't ask for one after each round of fixes. A large PR needs one before approval, last, and LGTMoose queues it by itself, once per commit, unless reviews are paused. Ask only when nothing else holds approval and none starts.
- `@lgtmoose explain` (or `@lgtmoose explain path:line`): Request an explanation for a finding.
- `@lgtmoose verify-plan`: Post the head's verification plan on the PR.
- `@lgtmoose verify`: Trigger an opt-in verify run when enabled at deployment and repository level.
- `@lgtmoose ignore`: Decline a finding in its thread.
- `@lgtmoose learn: <rule>` / `@lgtmoose remember`: Scoped team learnings (enforced by GitHub repository permissions in code).

## Machine-readable documentation

- Docs home: `https://lgtmoose.dev/docs`
- LLM index: `https://lgtmoose.dev/llms.txt`
- Plain Markdown mirrors (append `.md` to any docs route):
  - `https://lgtmoose.dev/docs/commands.md`
  - `https://lgtmoose.dev/docs/configuration.md`
  - `https://lgtmoose.dev/docs/verify.md`
  - `https://lgtmoose.dev/docs/security.md`
