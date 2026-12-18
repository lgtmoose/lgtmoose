# Deploying from GitHub Actions

Deploy a release from a small private deployment repository of your own, signed in to AWS with GitHub's OIDC token, with no AWS keys stored in GitHub.

The deployment repository holds your `lgtmoose.config.ts` and your own files, such as rule packs, and nothing of LGTMoose's code. A workflow there checks out `lgtmoose/lgtmoose` at a release tag, puts your repository inside that checkout, and runs `pnpm lgtmoose deploy --yes` with `LGTMOOSE_CONFIG` pointing at your config. Run `lgtmoose setup` once from your own machine first: it creates the GitHub App and stores its keys in Secrets Manager, where the workflow's deploy reads them.

## Where the config lives

`LGTMOOSE_CONFIG` is an absolute path, or a path from the root of the LGTMoose checkout. `deploy` and the `cdk synth` it runs both read the file it names.

The config that `setup` writes imports `@lgtmoose/config`. Node looks for that package in the config's own folder and the folders above it, and only the LGTMoose checkout has it installed. So check out your deployment repository into a folder inside the LGTMoose checkout, as the workflow below does (`lgtmoose/deployment`). A config somewhere else fails to load, and `deploy` says why. A config that imports only types from the package (`import type { DeployConfigInput } from "@lgtmoose/config"` with `satisfies DeployConfigInput`) can live anywhere.

Files your config imports with a relative path (`./rules/acme.ts`) are read from next to the config. Node needs the `.ts` extension in the import.

Pin the release's images by digest in the config, as [Deploying a release](releasing.md#deploying-a-release) shows: `images: { source: "release", version, digests }`. Change the tag in the workflow and the digests in the config in the same commit.

## The runner

`ubuntu-latest` works. Docker is already installed, and nothing else is needed for release images. Each release image becomes a CDK image asset whose Dockerfile is only `FROM <image>@<digest>`, built for `linux/arm64`. Docker pulls the arm64 image and runs nothing in it, so an x86 runner needs no QEMU. Building the images from the checkout (`images: { source: "build" }`) does run arm64 steps: on an x86 runner add `docker/setup-qemu-action` with `platforms: arm64`, or use an arm64 runner such as `ubuntu-24.04-arm`.

`--yes` passes `--require-approval never` to the CDK, so it never waits for a terminal. Without it, a deploy that widens IAM or security group access fails in CI, because the CDK has no terminal to ask. `deploy` never prompts otherwise. It updates the GitHub App's webhook with the App's key from Secrets Manager, so the runner needs nothing from GitHub but the checkout.

## The AWS side

### GitHub's OIDC provider

Once per account. Skip it if the account already has the provider.

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

### The role's trust policy

Accept only jobs that run in one environment of your deployment repository, here `production`. In the repository's **Settings → Environments**, set that environment's deployment branches to your default branch only, and add required reviewers if a person should approve each deploy. Pull requests and other workflows then can't assume the role.

GitHub's token names the repository by its subject prefix. For a repository created after July 15, 2026, the prefix includes the owner's and the repository's numeric IDs. Print it with `gh api repos/OWNER/REPO/actions/oidc/customization/sub --jq .sub_claim_prefix`, and put it before `:environment:production`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:OWNER/DEPLOYMENT_REPO:environment:production"
        }
      }
    }
  ]
}
```

A first deploy, or one that changes a database, can take more than an hour. Set the role's maximum session duration to 2 hours (`aws iam update-role --role-name lgtmoose-deploy --max-session-duration 7200`) and ask for it in the workflow.

### The role's permissions

The CDK deploys through the roles its bootstrap made in the account and region. The workflow's role only needs to assume them, plus the few calls `deploy` makes itself. Replace `ACCOUNT_ID` and `REGION`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CdkBootstrapRoles",
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::ACCOUNT_ID:role/cdk-hnb659fds-*-role-ACCOUNT_ID-REGION"
    },
    {
      "Sid": "CdkBootstrapCheck",
      "Effect": "Allow",
      "Action": ["cloudformation:DescribeStacks", "cloudformation:GetTemplate"],
      "Resource": "arn:aws:cloudformation:REGION:ACCOUNT_ID:stack/CDKToolkit/*"
    },
    {
      "Sid": "CdkBootstrapVersion",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:REGION:ACCOUNT_ID:parameter/cdk-bootstrap/hnb659fds/version"
    },
    {
      "Sid": "ReadDeploySecrets",
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": [
        "arn:aws:secretsmanager:REGION:ACCOUNT_ID:secret:lgtmoose/github-app-??????",
        "arn:aws:secretsmanager:REGION:ACCOUNT_ID:secret:lgtmoose/github-webhook-secret-??????",
        "arn:aws:secretsmanager:REGION:ACCOUNT_ID:secret:lgtmoose/github-app-oauth-??????",
        "arn:aws:secretsmanager:REGION:ACCOUNT_ID:secret:lgtmoose/provider/*"
      ]
    },
    {
      "Sid": "DashboardOAuthCopy",
      "Effect": "Allow",
      "Action": [
        "secretsmanager:CreateSecret",
        "secretsmanager:PutSecretValue",
        "secretsmanager:TagResource"
      ],
      "Resource": "arn:aws:secretsmanager:REGION:ACCOUNT_ID:secret:lgtmoose/github-app-oauth-*"
    },
    {
      "Sid": "CoworkerRestoreCheck",
      "Effect": "Allow",
      "Action": [
        "cloudformation:DescribeStacks",
        "cloudformation:ListStackResources",
        "cloudformation:DescribeChangeSet",
        "cloudformation:DeleteChangeSet"
      ],
      "Resource": "arn:aws:cloudformation:REGION:ACCOUNT_ID:stack/Lgtmoose-Coworker/*"
    },
    {
      "Sid": "DeletionProtectionCheck",
      "Effect": "Allow",
      "Action": ["rds:DescribeDBInstances", "rds:DescribeDBClusters"],
      "Resource": "*"
    },
    {
      "Sid": "ModelAndQuotaChecks",
      "Effect": "Allow",
      "Action": [
        "bedrock:GetInferenceProfile",
        "bedrock:GetFoundationModel",
        "bedrock:GetFoundationModelAvailability",
        "servicequotas:ListServiceQuotas",
        "servicequotas:ListAWSDefaultServiceQuotas"
      ],
      "Resource": "*"
    }
  ]
}
```

What each direct call is for:

| Call                                                                                                            | Why                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secretsmanager:GetSecretValue` on `lgtmoose/github-app` and `lgtmoose/github-webhook-secret`                   | The App's ID and key, to repoint its webhook after the deploy, and the webhook secret to set on it. Checked before anything is deployed.                                        |
| `secretsmanager:GetSecretValue` on `lgtmoose/provider/<id>`                                                     | Each shared provider that stores a credential must have one before the deploy. The model checks also use it.                                                                    |
| `secretsmanager:GetSecretValue`, `CreateSecret`, `PutSecretValue`, `TagResource` on `lgtmoose/github-app-oauth` | With the dashboard on, `deploy` copies the App's OAuth client into this secret when it's missing or changed (a new App). Once it's there, only the read happens.                |
| `bedrock:Get*`                                                                                                  | Checks that each configured Bedrock model can be called. On failure `deploy` warns and goes on.                                                                                 |
| `servicequotas:List*`                                                                                           | With the coworker on a Bedrock model, checks its quotas. On failure `deploy` warns and goes on.                                                                                 |
| `sts:GetCallerIdentity`                                                                                         | The account to bootstrap. Every identity may call it; no permission is needed.                                                                                                  |
| `cloudformation:DescribeStacks`, `GetTemplate` on `CDKToolkit`, `ssm:GetParameter`                              | `cdk bootstrap` runs before every deploy. When the bootstrap stack is current, it only reads it and changes nothing.                                                            |
| `sts:AssumeRole` on `cdk-hnb659fds-*`                                                                           | The CDK deploys, publishes the Lambda code and the image assets, and creates change sets through the bootstrap's deploy, file-publishing, image-publishing and lookup roles.    |
| `cloudformation:*` on `Lgtmoose-Coworker`                                                                       | With the coworker on and its database restored, `deploy` reads a change set the CDK prepares, to refuse a deploy that would replace that database, then deletes the change set. |
| `rds:DescribeDBInstances`, `DescribeDBClusters`                                                                 | After the deploy, checks that the database's deletion protection is on.                                                                                                         |

Not in the policy:

- **Updating the bootstrap.** When a release moves to a CDK version that needs a newer bootstrap stack, the bootstrap step fails with an access error. Run `pnpm lgtmoose deploy` for that release once from your machine with an admin profile, then the workflow again. The bootstrap creates IAM roles, which this role should not be able to do.
- **Repairing deletion protection.** If an interrupted `destroy` left the database unprotected, `deploy` warns that it couldn't turn protection back on. Turn it on in the RDS console, or add `rds:ModifyDBInstance`, `StartDBInstance` and `StopDBInstance`.

The bootstrap's deploy role passes the CloudFormation execution role, which by default has `AdministratorAccess`. Whoever can assume this role can change anything in the account through CloudFormation, so keep its trust policy to one environment of one repository.

## A workflow

A minimal job. Put your config at the root of the deployment repository, and replace the tag, the role's ARN and the region:

```yaml
name: Deploy LGTMoose
on:
  workflow_dispatch:
  push:
    branches: [main]
concurrency:
  group: lgtmoose-deploy
  cancel-in-progress: false
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    timeout-minutes: 120
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v7
        with:
          repository: lgtmoose/lgtmoose
          ref: v0.1.0 # the release whose digests are in lgtmoose.config.ts
          path: lgtmoose
      - uses: actions/checkout@v7
        with:
          path: lgtmoose/deployment
      - uses: pnpm/action-setup@v6
        with:
          package_json_file: lgtmoose/package.json
      - uses: actions/setup-node@v7
        with:
          node-version-file: lgtmoose/.nvmrc
          cache: pnpm
          cache-dependency-path: lgtmoose/pnpm-lock.yaml
      - run: pnpm install --frozen-lockfile
        working-directory: lgtmoose
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: arn:aws:iam::ACCOUNT_ID:role/lgtmoose-deploy
          aws-region: REGION
          role-duration-seconds: 7200
      - run: pnpm lgtmoose deploy --yes
        working-directory: lgtmoose
        env:
          LGTMOOSE_CONFIG: ${{ github.workspace }}/lgtmoose/deployment/lgtmoose.config.ts
```

Pin the actions by commit SHA if your organization requires it. `concurrency` keeps two deploys from running at once.
