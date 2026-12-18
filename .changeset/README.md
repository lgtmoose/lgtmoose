# Changesets

LGTMoose has one version: the version of the `lgtmoose` package (`apps/cli`). Every release is
tagged `v<that version>`. The other workspace packages are private parts of the same product and
stay at `0.0.0`, so a changeset always names `lgtmoose` and nothing else.

Add one with every pull request that changes code under `apps/`, `packages/` or `infra/`:

```bash
pnpm changeset
```

Pick `lgtmoose`, choose patch, minor or major, and write one or two sentences for the changelog,
in the words of someone who runs LGTMoose. For a change nobody running it would notice (tests,
refactors, CI), add an empty one instead:

```bash
pnpm changeset --empty
```

## Manual steps

When upgrading to the change needs someone to do something by hand, such as give the GitHub App a
new permission, run SQL, or deploy only while no reviews are running, end the changeset with a
`#### Manual steps` section:

```md
---
"lgtmoose": minor
---

Reviews read linked issues.

#### Manual steps

Give the GitHub App **Issues: Read** (App settings → Permissions) before you deploy.
```

Write the changelog summary first. Everything after the heading, to the end of the file, is the
steps' text, which the release puts at the top of its notes and in its `release.json`. The heading
is exactly `#### Manual steps`, once, and the section isn't empty. An empty changeset can't have
one: it never reaches the changelog.

CI checks this (`tools/release/check-changesets.mjs`). See [docs/releasing.md](../docs/releasing.md)
for how changesets become a release.
