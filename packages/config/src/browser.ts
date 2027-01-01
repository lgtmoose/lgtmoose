/**
 * The values the dashboard shows or checks in the browser, as `@lgtmoose/config/browser`. The
 * package's main entry has them too, but brings every schema, and zod, into the bundle. So no
 * imports here (apps/dashboard/scripts/bundle.test.mjs checks the bundle).
 */

/**
 * Commercial AWS Bedrock regions supported by multi-tenant cross-region BYO Bedrock AssumeRole
 * (`profile === "cloud"`, NIC-1554). Self-hosted deployments allow only `config.region` unless
 * `extraEgressHosts` adds more.
 */
export const CLOUD_BEDROCK_REGIONS = [
  "af-south-1",
  "ap-east-1",
  "ap-east-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ap-southeast-7",
  "ca-central-1",
  "ca-west-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "il-central-1",
  "me-central-1",
  "me-south-1",
  "mx-central-1",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
] as const;

/**
 * A verify environment's name: lowercase letters, digits and hyphens. It's the last part of its
 * secret's name, so it can't hold a `/`, and never `_`, so its compose file name splits cleanly.
 */
export const VERIFY_ENVIRONMENT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * How long a removed verify environment can be restored on AWS, as for provider credentials. The
 * dashboard's role may not delete one with less (NIC-1875).
 */
export const VERIFY_RECOVERY_DAYS = 7;

/**
 * The prefix of a verify environment's variables that a scenario may type into the app
 * (`fromEnv`, NIC-1874): test accounts' sign-in details.
 */
export const VERIFY_LOGIN_PREFIX = "VERIFY_LOGIN_";

/**
 * The most rows the dashboard's API sends for a list: all a person's repositories or one of them,
 * one pull request, or learnings of one status. A list this long may be cut off, and the page says so.
 */
export const DASHBOARD_LIST_LIMITS = {
  findings: 500,
  runs: 100,
  prFindings: 200,
  prRuns: 50,
  learnings: 200,
} as const;

/**
 * The longest address sign-in returns to (NIC-2716). The sign-in cookie holds it, and browsers drop
 * a cookie over 4 KB. The dashboard sends no longer one: encoded in the sign-in link, each
 * character can become three, and CloudFront refuses an address over 8,192 bytes.
 */
export const MAX_RETURN_LENGTH = 2000;
