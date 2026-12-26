# LGTMoose 🫎

An open-source AI pull request code reviewer for GitHub, self-hostable on AWS or Docker Compose or available via managed [LGTMoose Cloud](https://lgtmoose.dev). LGTMoose runs multi-model reviews across Amazon Bedrock, Anthropic Claude, OpenAI/Codex, and Grok Build inside isolated sandboxes, enforces deterministic merge decisions in code, and emits structured findings and verification plans readable by coding agents.

> **Status: alpha.** LGTMoose runs in production on AWS for a pilot organisation, and its end-to-end smoke test on a real AWS account has passed. Reviews run in shadow mode by default: they're recorded, not posted, until a deployment sets `shadow: false`. The first tagged release (v0.1.0) is still to come: it's tagged once the open items in the [release checklist](docs/releasing.md#checklist-for-v010) are done. Setup is in [docs/](docs/); report vulnerabilities as described in [SECURITY.md](SECURITY.md). The docs write the GitHub App handle as `@lgtmoose`; yours matches your App's slug, such as `@lgtmoose-acme`, unless you add `lgtmoose` to `commandAliases` (see [Commands](docs/commands.md#your-apps-handle)).

- **Reviews every PR** as a GitHub App: inline comments, a summary, a status label and a check run. Plain code, not the model, decides whether to approve.
- **Learns from your team.** `@lgtmoose learn: …` and declined findings become scoped learnings, stored in your database, and only people with write access can make them take effect. On a new install, it can start from your past code reviews: `lgtmoose learnings bootstrap` proposes your team's conventions for you to approve.
- **Runs on the model access you already have**: Amazon Bedrock, Anthropic or OpenAI API keys, or Claude, ChatGPT and Grok Build credentials where the vendor's terms allow it ([what each vendor's terms say](docs/providers.md)). When one provider's limit runs out, it falls back to the next.
- **Stays isolated by design.** The model runs in a sandbox with no GitHub token and network access restricted to its model API.

<!-- TODO: a screenshot of a real review, at docs/images/review.png, once the stack has run on a real repository. -->

See [an example summary comment](docs/example-review.md), rendered from the test data.

## Quickstart

You need Node 24, pnpm 10, Docker, the AWS CLI signed in to the account to deploy to, and a GitHub organization or account to install the App in.

```bash
git clone https://github.com/lgtmoose/lgtmoose && cd lgtmoose && pnpm install
```

```bash
pnpm lgtmoose setup
```

```bash
pnpm lgtmoose auth bedrock
```

```bash
pnpm lgtmoose deploy
```

- **`setup`** creates the GitHub App, stores its keys in AWS Secrets Manager and writes `lgtmoose.config.ts`.
- **`auth`** stores or checks a model provider's credential: `bedrock` (the default, no key to store), `claude`, `codex`, `grok-build`, `api-key` or `vertex`.
- **`deploy`** bootstraps the AWS CDK the first time, deploys every stack, points the App's webhook at the gateway and prints the install link.

Then install the App on your repositories. Setup prints the App's handle, such as `@lgtmoose-acme`: that's what commands use in PR comments, unless you also add `commandAliases: ["lgtmoose"]`. [Getting started](docs/index.md) covers the AWS permissions a scoped role needs, Docker on x86 Linux, and pinning Bedrock models.

## Using LGTMoose with coding agents

Coding agents (Claude Code, Codex, Cursor, and CI scripts) can inspect LGTMoose review state, resolve findings, and review a branch before its pull request without parsing GitHub UI threads:

- **Agent Markdown & CI gating:** `pnpm lgtmoose findings <owner/repo>#<pr> --format md --gate` prints open findings using the exact `@lgtmoose/core/agent-markdown` format as the dashboard's **Copy for agent** button and exits `0` (approved at head), `2` (held by blocking/should-fix findings), or `1` (missing, stale, incomplete, or shadow).
- **Acknowledge or decline findings:** `pnpm lgtmoose findings ack <id> fixed` queues a finding for priority recheck; `pnpm lgtmoose findings ack <id> declined --reason "<why>"` records an intentional decline. With several tenants, such as LGTMoose Cloud, add `--org <login>`, the repository's owner; any other deployment refuses it.
- **Verification plans & run history:** `pnpm lgtmoose plan <owner/repo>#<pr> --format md` prints the PR head's verification plan when `verify_plan` is enabled; `pnpm lgtmoose runs <owner/repo>#<pr>` lists run status and decisions.
- **Review before a pull request:** `pnpm lgtmoose review --local --dir <checkout> [--base <ref>] [--json]` reviews the current branch's commits on your machine, without GitHub. It never counts for a pull request's gate.
- **Local dry-run review:** `pnpm lgtmoose review <owner/repo>#<pr> --dry-run [--json]` runs the full review pipeline on an open pull request locally, without posting to GitHub.
- **Agent skill & plain Markdown docs:** Load [`SKILL.md`](SKILL.md) in your agent workspace, or fetch `https://lgtmoose.dev/llms.txt` and `.md` page mirrors (`https://lgtmoose.dev/docs/commands.md`, `https://lgtmoose.dev/docs/configuration.md`).

## Documentation

The docs are in [`docs/`](docs/index.md), published at [lgtmoose.dev/docs](https://lgtmoose.dev/docs) and on GitHub Pages from `main`. Each push to `main` also starts the site's docs build in `lgtmoose/cloud` (`.github/workflows/docs-dispatch.yml`).

- [Architecture](docs/architecture.md): the components, how a review runs, and the security controls
- [Configuration reference](docs/configuration.md), [Providers and auth](docs/credentials.md), [Rule packs](docs/rule-packs.md)
- [Commands](docs/commands.md), [Learning](docs/learning.md), [Feedback signals](docs/feedback.md), [Ticket coverage](docs/tickets.md), [Dashboard](docs/dashboard.md), [Evals](docs/evals.md)
- [Costs](docs/costs.md), [Troubleshooting](docs/troubleshooting.md), [Upgrading](docs/upgrading.md), [Releasing](docs/releasing.md)
- [Security](docs/security.md), and the [security policy](SECURITY.md) for reporting a vulnerability

## Repository layout

```
apps/cli/        lgtmoose CLI (setup · auth · deploy · review --dry-run · findings · runs · plan)
apps/control/    control task and Lambdas: prepares batches, posts results, commands, reconciler
apps/gateway/    webhook gateway: verifies, dedupes and queues GitHub deliveries
apps/sandbox/    sandbox task: runs a model on one batch; one model credential, no GitHub token
apps/egress-proxy/ the sandbox's only way out: CONNECT proxy with an exact-host allowlist
apps/verify-runner/ opt-in verify runs: starts a PR's app, runs scenarios in headless Chromium
packages/core/   pure domain logic: findings, fingerprints, decision, agent-markdown
packages/config/ schemas and defaults for lgtmoose.config.ts and .lgtmoose.yaml
packages/db/     Postgres schema and migrations
packages/git/    local checkouts: clone at a SHA, review diffs, comment positions
packages/harness/ agent CLIs run headless on one batch: read-only tools, zod-checked JSON
packages/learnings/ the learnings store, its write policy and retrieval
packages/evals/   eval fixtures, scores, the recall gate and the provider matrix
packages/pipeline/ one whole review in-process, without posting (review --dry-run, evals)
packages/planner/ what to review and in what order: skips, risk tiers, batches, reading depth
packages/roles/  agent roles: reviewer and reply-judge prompts, rule packs, untrusted-text wrapping
packages/poster/  posts a run: one review, inline comments, check run, summary, labels
packages/summary/ the PR summary comment and status label sync
packages/verify-scenarios/ the verify-run scenario format: versioned schema and parser
packages/verify-environments/ verify environments: the .env parser, limits and stores (CLI, dashboard)
infra/cdk/       AWS CDK app
infra/sandbox/   the sandbox image: pinned agent CLIs
deploy/compose/  docker compose deployment for hosts other than AWS
docs/            the documentation site
SKILL.md         coding-agent skill entry point
```

## Development

Requires Node 24 and pnpm 10.

```bash
pnpm install
```

```bash
pnpm run check   # format, lint, typecheck, test, build, run the built CLI, migrations, cdk synth
```

The migration runner also has an integration test against a real Postgres with pgvector (`test:integration`). CI always runs it; locally it runs when `LGTMOOSE_TEST_DATABASE_URL` points at an admin connection:

```bash
pnpm db:test:start   # the same pinned image as CI, from tools/test-postgres/Dockerfile
```

```bash
LGTMOOSE_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm turbo run test:integration
```

After changing a config schema in `packages/config`, regenerate the JSON Schemas and the configuration reference:

```bash
pnpm --filter @lgtmoose/config schema && pnpm --filter @lgtmoose/config docs
```

## Roadmap

1. **M1:** skeleton in shadow mode: setup wizard, CDK stacks, gateway, first reviewer, `review --dry-run`
2. **M2:** Step Functions workflow, sandbox tasks, deterministic decision and posting
3. **M3:** providers: Codex, Grok Build, Bedrock, API keys, credential broker, fallback chain
4. **M4:** quality: parallel batches, cross-file pass, verifier, evals
5. **M5:** conversation and learning: reply judge, commands, learnings, dashboard
6. **M6:** public release v0.1.0

## Self-hosting vs. LGTMoose Cloud (open-core)

LGTMoose follows an open-core model: **if self-hosters run it, it is open; if only we run it, it is private.** Everything self-hosters deploy — the reviewer core, sandboxes, learning store, verify runs, CLI, dashboard, and AWS/Docker Compose infrastructure — stays open source under Apache-2.0 in this repository. Only the control plane that operates [LGTMoose Cloud](https://lgtmoose.dev) lives in the private `lgtmoose/cloud` repository: billing (GitHub Marketplace and Stripe), the staff admin console, the marketing site, and the Cloud deployment.

See [lgtmoose.dev](https://lgtmoose.dev), [Self-host vs. Cloud](https://lgtmoose.dev/self-host-vs-cloud), [Pricing](https://lgtmoose.dev/pricing), and [Docs](https://lgtmoose.dev/docs).

## License

[Apache-2.0](LICENSE)
