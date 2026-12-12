# Getting started with LGTMoose Cloud

Start automated pull request reviews on LGTMoose Cloud with minimal GitHub App permissions, .lgtmoose.yaml triggers, and the hosted web dashboard.

LGTMoose Cloud runs the same open-core review engine, isolated model sandboxes, deterministic decision rules, and coding-agent output formats as self-hosted LGTMoose without requiring you to deploy or operate AWS infrastructure.

## 1. Install the GitHub App

1. Open [lgtmoose.dev](https://lgtmoose.dev) and sign in with GitHub.
2. Install the LGTMoose Cloud GitHub App on your organization or personal account.
3. Choose **All repositories** or select the specific repositories you want reviewed.

New pull requests in selected repositories are reviewed automatically according to each repository's base-branch configuration.

## 2. Minimal GitHub App permissions

LGTMoose Cloud asks only for the permissions needed to read diffs, inspect checks/threads, and post review feedback:

- **Repository contents: read-only (`contents: read`)** — LGTMoose Cloud never requests `contents: write` and never pushes commits or alters branches in your repositories.
- **Pull requests & checks: read and write** — posts inline review comments, summary comments, check runs, and status labels.
- **Issues / metadata / organization read** — handles `@lgtmoose` review commands and verifies org/repo access for the hosted dashboard.

Review prompts run inside isolated sandboxes with zero GitHub tokens and strict outbound egress restrictions. See [Security](security.md) and [Architecture](architecture.md).

## 3. Configure `.lgtmoose.yaml` review triggers

Repository behavior is controlled by an optional `.lgtmoose.yaml` at the repository root. LGTMoose always reads `.lgtmoose.yaml` from the pull request's **base branch**, never from the unreviewed PR branch itself.

```yaml
review:
  trigger: auto # or label / command
skip:
  - "dist/**"
rulepacks:
  - typescript
verify_plan:
  enabled: true
```

- See [Configuration reference](configuration.md) for every `.lgtmoose.yaml` key, `skip` globs, and `decline.blocking_by`.
- See [Commands](commands.md) for `@lgtmoose` comment triggers (`review`, `full review`, `explain`, `ignore`, `learn: ...`, `verify-plan`).

## 4. Hosted web dashboard and coding agents

Sign in with GitHub at your LGTMoose Cloud dashboard to view open findings, review runs, team learnings, acceptance signals, and active contributor counts across the repositories you can see:

- **Org owners** can approve or retire team learnings and update runtime overrides without editing config files.
- **Developers and coding agents** can use **Copy for agent** in the dashboard or run the open-source CLI (`lgtmoose findings <owner/repo>#<pr> --format md --gate`, `lgtmoose plan`, `lgtmoose runs`) to consume findings directly in Claude Code, Codex, or CI. See [Dashboard](dashboard.md).

## 5. Data retention and privacy

LGTMoose Cloud expires code-bearing S3 artifacts (repository checkouts, batch inputs/outputs, transcripts, sealed handoffs, and verify snapshots) automatically within **24 hours** (Business & Enterprise), **48 hours** (Pro), or **72 hours** (Trial & Open Source), enforced by both a 72-hour S3 lifecycle backstop and a scheduled retention sweep monitored by CloudWatch alarms (`RetentionSweepCompleted`).

- **Kept in Postgres (RLS-isolated):** finding titles/bodies/cited locations, review run records, approved team learnings, and usage rollups remain available until DSAR workspace deletion.
- **Logs:** credentials and code payloads are redacted; CloudWatch log groups keep `30` days by default (`logRetentionDays` configurable per environment). See [Security](security.md#cloud-data-retention-and-privacy) for details.

## 6. Switching between Cloud and self-hosting

LGTMoose follows an open-core model: `.lgtmoose.yaml` configuration, rule packs, findings formats, and learnings work identically across LGTMoose Cloud and self-hosted deployments.

- Compare managed hosting and self-hosting at [Self-host vs. Cloud](https://lgtmoose.dev/self-host-vs-cloud) and [Pricing](https://lgtmoose.dev/pricing).
- To deploy in your own AWS account instead, see [Getting started (AWS self-hosted)](index.md); for single-host self-hosting, see [docker compose](compose.md).
