# The deployment repository template

Copy a private repository that deploys the LGTMoose release it pins, and gets one pull request at a time to move that pin to each newer release.

[`examples/deployment-repo/`](https://github.com/lgtmoose/lgtmoose/tree/main/examples/deployment-repo) is a starting point for the repository [Deploying from GitHub Actions](deploy-from-github-actions.md) describes. Copy its files into a new private repository of your own. It holds:

- `lgtmoose.config.ts`: an example config. Replace it with yours, and keep its `images` key, which reads the pin.
- `lgtmoose-release.json`: the pin. It names a release by its version, its tag, the commit the tag pointed to, the registry and each image's digest. The template's pin names no release yet.
- `.github/workflows/deploy-lgtmoose.yml`: deploys the pinned release on every push to the default branch, so on every merged pull request.
- `.github/workflows/update-lgtmoose.yml`: once a day, opens a pull request that moves the pin to the newest release, or updates the one it opened before.
- `scripts/update-lgtmoose.mjs`: what the update workflow runs, with its tests and `release.json` fixtures. It has no dependencies. `node --test scripts/update-lgtmoose.test.mjs` runs the tests.

Nothing deploys until a person merges a pull request. The update workflow never merges and never turns auto-merge on.

Private rule packs don't work with release images, as [Deploying from GitHub Actions](deploy-from-github-actions.md) explains. Deploy from a checkout instead if you need them.

## Setting it up

1. **Make the repository.** Create a private repository and copy in the files of `examples/deployment-repo/`, keeping their paths. Put your config, from `pnpm lgtmoose setup`, in `lgtmoose.config.ts`, with the template's `images` key and its `import` of `./lgtmoose-release.json`. If your default branch isn't `main`, change `branches` in the deploy workflow.
2. **Set up AWS.** Create GitHub's OIDC provider and the deploy role, as [The AWS side](deploy-from-github-actions.md#the-aws-side) shows, and put the role's ARN and your region in the deploy workflow. Create the `production` environment (Settings → Environments), with deployment branches set to your default branch only.
3. **Let the workflow open pull requests.** In Settings → Actions → General, turn on "Allow GitHub Actions to create and approve pull requests". The update workflow opens them with the workflow's `GITHUB_TOKEN`.
4. **Pin a release.** Run the Update LGTMoose workflow (Actions → Update LGTMoose → Run workflow). It opens a pull request that pins the newest release.
5. **Deploy the first time from your machine.** The workflow's role can't create the CDK bootstrap, so the first deploy runs with an admin profile. Check out the release's commit, which the pull request shows, put the pull request's branch of your repository inside that checkout, and deploy:

   ```bash
   git clone https://github.com/lgtmoose/lgtmoose && cd lgtmoose && git checkout <commit>
   ```

   ```bash
   git clone -b lgtmoose-update <your repository> deployment && pnpm install
   ```

   ```bash
   LGTMOOSE_CONFIG=deployment/lgtmoose.config.ts pnpm lgtmoose deploy
   ```

6. **Merge the pull request.** The deploy workflow deploys the same release again, which changes nothing.

Do the same from your machine whenever a release's aws-cdk needs a newer CDK bootstrap: the workflow's deploy fails at the bootstrap step, as [Not in the policy](deploy-from-github-actions.md#the-roles-permissions) says. Run that one deploy with an admin profile, then re-run the workflow.

The deployment repository has to be checked out inside the LGTMoose checkout, here as `deployment`, in the workflow too: the config imports `@lgtmoose/config`, which only the checkout has installed (see [Where the config lives](deploy-from-github-actions.md#where-the-config-lives)).

## The deploy workflow

On a push to the default branch, or when you run it by hand, it reads the pin. While the pin names no release, it says so and deploys nothing. Otherwise it checks out `lgtmoose/lgtmoose` at the pin's commit, not its tag, since a tag can be moved. It puts your repository inside that checkout, checks that the checkout's version is the pin's, and runs `pnpm lgtmoose deploy --yes`.

Its job is the one in [A workflow](deploy-from-github-actions.md#a-workflow): the same actions, pinned by commit SHA, with `persist-credentials: false`, and the same role.

## The update workflow

Once a day (`schedule`), or when you run it by hand, it runs `scripts/update-lgtmoose.mjs`. The script:

1. Lists the releases of `lgtmoose/lgtmoose` and takes every release newer than the pinned one. Drafts and pre-releases are left out. With nothing pinned, it takes only the newest. It stops when the pinned release isn't among the newest 100.
2. Reads each one's `release.json` ([The release manifest](releasing.md#the-release-manifest)). A release's `manualSteps` covers only its own version, so the script reads every release between the pinned one and the newest. It stops when a release has no `release.json`, or one in a format it doesn't read.
3. Resolves the newest release's tag to its commit, and verifies each of its images with `gh attestation verify`: built by `lgtmoose/lgtmoose`'s release workflow, from that tag, at that commit. It stops, and opens nothing, when one doesn't verify.
4. Writes the newest release's version, tag, commit, registry and digests to `lgtmoose-release.json`, and the pull request's title and body.

The workflow then pushes the change to the `lgtmoose-update` branch, and opens a pull request from it, or updates the one already open. There is one update pull request at a time, always for the newest release; it covers every release since the pinned one. When a newer release comes out before you merge, the same pull request moves to it. Don't turn on auto-merge on the update pull request: the workflow pushes a newer release to it before it turns auto-merge off, so a pull request whose checks pass at once can merge the newer release in between. When the pin already names the newest release, the workflow closes an open update pull request.

The pull request shows the commit, each image's digest and each release's changelog, from its release notes. When any release it covers has manual steps, its title ends with "(manual steps)", it has the `manual-steps` label, and its body lists each release's steps. Merging deploys, so do any step that has to come before the deploy first.

### Checks on the update pull request

A pull request opened or updated with a workflow's `GITHUB_TOKEN` doesn't start other workflows. If your repository runs checks on pull requests, or requires them to merge, they don't run on the update pull request. To run them, close the pull request and reopen it, which starts them as you. Or have the workflow use a GitHub App's token instead of `GITHUB_TOKEN`, as LGTMoose's own release workflow does for its version pull request ([Owner setup](releasing.md#owner-setup-once)), with **Contents** and **Pull requests** read and write. Merging is unaffected: the merge is yours, so it starts the deploy workflow.

## What it doesn't do

- **It isn't a GitHub template repository.** Copy the files. You can make your copy a template repository yourself.
- **No auto-merge, even for patch releases.** Every release waits for a person to merge it.
- **Docker compose isn't covered.** The template deploys to AWS. See [docker compose](compose.md) for that deployment.
