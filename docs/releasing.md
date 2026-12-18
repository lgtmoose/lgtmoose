# Releasing

How LGTMoose versions changesets, tags releases, and publishes control, egress proxy, sandbox, and verify-runner container images to GitHub Packages.

LGTMoose has one version, the `lgtmoose` package's (`apps/cli/package.json`). A release is a `v<version>` tag, the control, egress proxy, sandbox and verify runner images published to GHCR, and a GitHub release that lists each image's digest, with a `release.json` manifest. No release has been cut yet.

## How changes become a release

1. **Every pull request** that changes code under `apps/`, `packages/` or `infra/` adds a
   changeset: `pnpm changeset`, naming `lgtmoose` with a patch, minor or major bump and a line or
   two for the changelog. A change nobody running LGTMoose would notice gets an empty one,
   `pnpm changeset --empty`. The release workflow's changeset check enforces this, and only
   `lgtmoose` may be named (see `.changeset/README.md`). A change that needs a step by hand when
   upgrading, such as a new GitHub App permission or SQL to run, ends its changeset with a
   `#### Manual steps` section (see below).
2. **On `main`**, the release workflow opens or updates a "Version packages" pull request. It
   applies the pending changesets: it bumps `apps/cli/package.json` and writes
   `apps/cli/CHANGELOG.md`. Merging it publishes nothing.
3. **The owner tags the release** when it's ready (the checklist below), and pushes the tag. That
   is the only thing that publishes.

**Why one version:** LGTMoose is deployed as a whole, from one checkout, and its packages are
private: nobody installs `@lgtmoose/core` on its own. One version answers "what am I running?"
in one word, and a tag names exactly the code and images that go together.

## What a tag does

For each image, on `ubuntu-latest`, building linux/arm64 under emulation (deployments run on
arm64):

1. Checks the tag matches `apps/cli/package.json`'s version.
2. Builds the image and checks it starts (read-only, as in a task): the control image runs node
   and git, the proxy runs node, the sandbox runs `claude` and `codex`, the verify runner runs
   node and has Chromium's headless shell. None of them has npm.
3. Scans it with Trivy. A fixable high or critical vulnerability fails the release, and nothing is
   pushed. Accepted ones are in `.trivyignore`, each with a reason and an expiry.
4. Pushes it to `ghcr.io/<owner>/lgtmoose-<image>:<tag>` with an SBOM and BuildKit provenance,
   and adds a GitHub build provenance attestation.

Then it creates the GitHub release: the manual steps, if any change needs them, the changelog
section, a table of digests, the `gh attestation verify` commands, and the `images` config that
deploys exactly those images. It attaches `release.json` (below).

Before it builds anything, the plan job writes the notes and the manifest with placeholder
digests. A tag whose version has no section in `apps/cli/CHANGELOG.md` fails there: without one
the manifest can't say whether the release needs manual steps.

**The sandbox image has no Grok Build CLI.** The release builds it without build args, and the
Workflow stack passes the CLI's version and checksum (`GROK_BUILD_SHA256` in
`packages/harness/src/version.ts`) only when it builds the image for a deploy with a `grok-build`
provider. The config refuses `grok-build` with release images; deploy from a build to use it.

Pull requests that change `.github/workflows/release.yml` or `tools/release/` run steps 2 and 3
as a dry run, without logging in, pushing or attesting, and write the notes and manifest for
`apps/cli/package.json`'s version with placeholder digests.

## Manual steps

Some upgrades need a step by hand: a new GitHub App permission, SQL to run, or a deploy only
while no reviews are running. The changeset for such a change ends with a `#### Manual steps`
section, after its changelog summary:

```md
---
"lgtmoose": minor
---

Reviews read linked issues.

#### Manual steps

Give the GitHub App **Issues: Read** (App settings → Permissions) before you deploy.
```

The changeset check refuses a heading written another way (`### Manual steps`, `Manual steps:`,
`**Manual steps**` or `#### Manual upgrade steps`, say), a second one, an empty section, one
before the summary, and one in an empty changeset. The release tooling fails, rather than read a
release as having no manual steps, when a line in the version's changelog section looks like a
manual steps heading but isn't one inside an entry, or when an entry's steps are empty.
`changeset version` copies the whole changeset into the version's changelog entry, so the
section is there too, indented under the entry. The release tooling
(`tools/release/manual-steps.mjs`) reads it back from that version's section: the notes start
with "Manual steps when upgrading", and `release.json` lists the steps.

## The release manifest

Each release has a `release.json` asset, for tools that update a deployment to a release without
reading its notes:

```json
{
  "schema": 1,
  "version": "0.2.0",
  "tag": "v0.2.0",
  "registry": "ghcr.io/lgtmoose",
  "images": {
    "control": "sha256:…",
    "sandbox": "sha256:…",
    "egressProxy": "sha256:…",
    "verifyRunner": "sha256:…"
  },
  "manualSteps": true,
  "steps": [
    {
      "summary": "Reviews read linked issues.",
      "text": "Give the GitHub App **Issues: Read** (App settings → Permissions) before you deploy."
    }
  ]
}
```

- `schema` is the manifest's format, 1. A change that a reader of this one would misread bumps
  it; a new field doesn't.
- `images` has the keys of `images.digests` in `lgtmoose.config.ts`, and `registry` is its
  `images.registry`.
- `manualSteps` is true when any change in the release needs a step by hand. Each entry of
  `steps` is one change's: `summary` is its changelog line, and `text` is its Manual steps
  section, as Markdown. Without manual steps, `steps` is empty.
- `manualSteps` and `steps` cover only this version's changelog section, not the releases before
  it. A tool updating a deployment across several versions reads the manifest of each release in
  between and does all their steps.

`tools/release/release-manifest.mjs` writes it.

## Deploying a release

Building from the checkout stays the default (`images: { source: "build" }`). To deploy a
release's images instead:

1. Check out the release's tag, so the CDK app and the images match.
2. Verify each image (it checks the image was built by this repository's release workflow from
   that tag):

   ```bash
   gh attestation verify oci://ghcr.io/lgtmoose/lgtmoose-control@sha256:… --repo lgtmoose/lgtmoose
   ```

3. Set `images` in `lgtmoose.config.ts` as the release notes show:

   ```ts
   images: {
     source: "release",
     version: "0.1.0",
     digests: { control: "sha256:…", sandbox: "sha256:…", egressProxy: "sha256:…" },
     // With verify runs on, also: verifyRunner: "sha256:…"
   },
   ```

4. `pnpm lgtmoose deploy`.

To deploy a release from GitHub Actions, with your config in a repository of your own, see
[Deploying from GitHub Actions](deploy-from-github-actions.md).

Images are pinned by digest, never by tag: a tag can be moved after you verified it, a digest
can't. CDK turns each one into an image asset whose Dockerfile is only `FROM <image>@<digest>`,
which Docker pulls on your machine and CDK pushes to your account's ECR, as it does for built
images. So tasks pull from ECR, and the sandbox subnet keeps its no-internet rule: its only
routes are the VPC endpoints. Docker still has to run during a deploy, but nothing is compiled.

`lgtmoose deploy` checks GitHub's public API for the latest release and warns when your checkout
is older. It never stops a deploy, and says so when it can't check (offline, say). Set
`LGTMOOSE_NO_RELEASE_CHECK=1` to skip it.

## Consuming from `lgtmoose/cloud` (pinned git release tag / tarball)

The internal workspace packages in `lgtmoose/lgtmoose` stay `"private": true` and are not published to npm or GitHub Packages. Instead, the private `lgtmoose/cloud` repository consumes the open-core CDK composition surface and runtime packages from a pinned `lgtmoose/lgtmoose` release tarball — requiring no npm or GitHub Packages registry tokens in Cloud CI or deployments.

- **Pinned revision (`lgtmoose-core.lock.json`):** `lgtmoose/cloud` pins the exact upstream `lgtmoose/lgtmoose` reference in `lgtmoose-core.lock.json` as either a `v<version>` release tag or a full 40-character commit SHA (never a moving branch name such as `main`), keeping builds and `cdk synth` reproducible.
- **Public `@lgtmoose/cdk` composition contract:** Building `@lgtmoose/cdk` (`pnpm --filter @lgtmoose/cdk build`) emits `dist/index.js` and `dist/index.d.ts` with `buildApp`, `BuildAppOptions` (`env`, `crossRegionReferences`, `dashboardDomain`, `assets`, `multiTenant`), `LgtmooseAssetOverrides`, `LgtmooseStacks`, `STACK_NAMES`, `DATABASE_NAME`, `resolveLogRetention`, and the stack classes. Passing `dashboardDomain` (custom hostname + `us-east-1` CloudFront ACM certificate) automatically enables `crossRegionReferences` on `DashboardStack`, and `env` lets `lgtmoose/cloud` target its deployment account and region (such as `us-east-2`) without affecting self-hosted `lean` or `standard` templates.
- **Upgrade workflow:** Land changes in `lgtmoose/lgtmoose` with a `lgtmoose` changeset and cut a `v<version>` tag (or select a verified `main` commit SHA), update `lgtmoose-core.lock.json` in `lgtmoose/cloud`, rebuild the pinned `@lgtmoose/cdk` and runtime bundles, and verify `lgtmoose/cloud` CI (`pnpm check`, tests, and `cdk synth`) before deploying. Self-hosted users deploying from a checkout or using `images: { source: "release" }` are unaffected.

## Owner setup (once)

- **GHCR visibility.** The first release creates the three packages, private by default because
  the repository is private. Make them public (package settings → Change visibility), or give
  each deploying account read access. Note that a private package means `docker pull` during a
  deploy needs `docker login ghcr.io` with a token that can read packages.
- **A release App opens the version pull request.** A pull request opened with the workflow's
  `GITHUB_TOKEN` does not start other workflows, so "Version packages" would have no checks and
  the `main` ruleset could not merge it. Create a GitHub App that is not the review App. Give it
  **Contents: Read and write** and **Pull requests: Read and write**, install it on this
  repository. Store its Client ID as the repository variable `RELEASE_CLIENT_ID` and its private
  key as the repository secret `LGTMOOSE_RELEASE_APP_PRIVATE_KEY`. The version job mints an
  installation token from those for this repository only, and it asks for only those two
  permissions. Create them before the next push to `main`, or that job fails and you run
  `pnpm changeset version` yourself in a pull request. The Actions setting that lets a workflow
  token open pull requests does not apply to this job.
- **Protect `v*` tags** (Settings → Rules → New tag ruleset) so only maintainers can push them:
  pushing one publishes images.

## Checklist for v0.1.0

Tag v0.1.0 once M1–M6's acceptance criteria pass. Open now:

- [x] NIC-853: the AWS smoke test passes on a real account ([smoke-test.md](smoke-test.md)).
- [ ] NIC-848: the pilot rollout on real repositories.
- [x] NIC-840: the dashboard: sign-in, open findings, review runs, the learnings queue (approve and reject), provider usage and acceptance by rule category.
- [ ] NIC-843: the docker compose deployment is built ([compose.md](compose.md)); it still needs a real run on a host, as the AWS smoke test had.
- [ ] NIC-838: the monthly learnings sync pull request (waiting on the decision between
      `contents: write` for every install and an opt-in permission).

Then:

1. Merge the "Version packages" pull request, so `apps/cli/package.json` says `0.1.0` and the
   changelog has its section.
2. On an up-to-date `main`:

   ```bash
   git tag -s v0.1.0 -m "LGTMoose 0.1.0"
   ```

   ```bash
   git push origin v0.1.0
   ```

3. Watch the release workflow. If a scan fails, fix it on `main`, then delete the tag (local
   and remote) and tag again: nothing was pushed.
4. Check the release notes, then verify one image with `gh attestation verify` as above.
5. Mark NIC-847 Done.
