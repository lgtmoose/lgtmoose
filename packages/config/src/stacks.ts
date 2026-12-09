/**
 * CloudFormation stack names and CDK context flags. The CDK app defines the stacks with these
 * names; `lgtmoose deploy` and `destroy` drive them, so both sides must agree.
 */
export const STACK_NAMES = {
  meta: "Lgtmoose-Meta",
  network: "Lgtmoose-Network",
  data: "Lgtmoose-Data",
  api: "Lgtmoose-Api",
  proxy: "Lgtmoose-Proxy",
  workflow: "Lgtmoose-Workflow",
  /** Only with `dashboard: true` (the default). */
  dashboard: "Lgtmoose-Dashboard",
} as const;

/** Stack outputs the CLI reads from `cdk deploy --outputs-file`. */
export const STACK_OUTPUTS = {
  api: { githubWebhookUrl: "GithubWebhookUrl" },
  /** The egress proxy's URL for sandbox tasks' HTTPS_PROXY, e.g. http://egress-proxy.lgtmoose.internal:3128. */
  proxy: {
    proxyUrl: "ProxyUrl",
    /** The verify egress proxy's URL (NIC-1321). Only with verify runs on and `verify.hosts`. */
    verifyProxyUrl: "VerifyProxyUrl",
  },
  data: {
    artifactBucketName: "ArtifactBucketName",
    databaseSecretArn: "DatabaseSecretArn",
    databaseIdentifier: "DatabaseIdentifier",
  },
  /** What the review workflow (NIC-811) needs to run tasks. */
  workflow: {
    clusterArn: "ClusterArn",
    controlTaskDefinitionArn: "ControlTaskDefinitionArn",
    controlSubnetIds: "ControlSubnetIds",
    controlSecurityGroupId: "ControlSecurityGroupId",
    sandboxSubnetIds: "SandboxSubnetIds",
    sandboxSecurityGroupId: "SandboxSecurityGroupId",
    /** JSON: provider id → that provider's sandbox task definition ARN. */
    sandboxTaskDefinitionArns: "SandboxTaskDefinitionArns",
    /** The review state machine, for the dispatcher (NIC-812) to start executions of. */
    stateMachineArn: "StateMachineArn",
    /**
     * The verify run tasks' definitions, as JSON from base image name to ARN (NIC-1358), and the
     * runner's security group (NIC-1321), for starting one in the sandbox subnets. Only with
     * verify runs on.
     */
    verifyRunTaskDefinitionArns: "VerifyRunTaskDefinitionArns",
    verifyRunnerSecurityGroupId: "VerifyRunnerSecurityGroupId",
  },
  dashboard: {
    /** https://<id>.cloudfront.net, where people open the dashboard. */
    dashboardUrl: "DashboardUrl",
    /** The GitHub App's callback URL for the dashboard's sign-in. */
    oauthCallbackUrl: "OAuthCallbackUrl",
  },
} as const;

export const CDK_CONTEXT = {
  /**
   * Synthesizes the database without deletion protection. `lgtmoose destroy` turns protection
   * off through the RDS API and passes this so the template agrees; CloudFormation still takes a
   * final snapshot.
   */
  allowDatabaseDeletion: "lgtmoose:allowDatabaseDeletion",
  /**
   * `lgtmoose destroy --purge` deploys the Data stack with this: no final snapshot, and the
   * database secret, the bucket and its objects go too. RDS's CloudWatch logs expire on their own.
   */
  purge: "lgtmoose:purge",
  /**
   * Builds the sandbox image with the Grok Build CLI although its checksum isn't recorded yet. The
   * same as `LGTMOOSE_ALLOW_UNVERIFIED_GROK_BUILD=1`; without either, a grok-build provider fails
   * synth until the checksum is in packages/harness/src/version.ts.
   */
  allowUnverifiedGrokBuild: "lgtmoose:allowUnverifiedGrokBuild",
} as const;

/**
 * Where the reconciler keeps the latest feedback report (NIC-841) in the artifact bucket, for
 * `lgtmoose feedback report` and the dashboard to read.
 */
export const FEEDBACK_REPORT_KEY = "reports/feedback/latest.json";

/**
 * The keys of each head's verification plan in the artifact bucket (NIC-1242, `headKeys` in
 * @lgtmoose/pipeline), as an IAM pattern: the dashboard API reads these for `lgtmoose plan`
 * (NIC-1284), and nothing else under `runs/`.
 */
export const VERIFY_PLAN_KEY_PATTERN = "runs/heads/*/verify-plan.json";

/**
 * Where `lgtmoose learnings bootstrap` leaves its requests in the artifact bucket (NIC-1080), one
 * JSON object per request, for the reconciler to take in and remove.
 */
export const BOOTSTRAP_REQUEST_PREFIX = "requests/learnings-bootstrap/";

/**
 * The header `lgtmoose findings` sends the person's GitHub token in (NIC-1140). Not
 * `Authorization`, which CloudFront drops from a GET.
 */
export const DASHBOARD_TOKEN_HEADER = "x-lgtmoose-github-token";

/**
 * The dashboard's Content-Security-Policy, on every response, the page and the API: scripts and
 * styles from its own origin only (the page has no inline script or style), no framing, no
 * plugins, and the API the only place it connects to. Sign-in leaves by navigation, which CSP
 * doesn't restrict. CloudFront sends it on AWS and the dashboard server under docker compose.
 */
export const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
