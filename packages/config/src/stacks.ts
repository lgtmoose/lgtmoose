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
  /** Only with `coworker.enabled` (off by default). */
  coworker: "Lgtmoose-Coworker",
} as const;

/** Stack outputs the CLI reads from `cdk deploy --outputs-file`. */
export const STACK_OUTPUTS = {
  api: { githubWebhookUrl: "GithubWebhookUrl" },
  /** The egress proxy's URL for sandbox tasks' HTTPS_PROXY, e.g. http://egress-proxy.lgtmoose.internal:3128. */
  proxy: {
    proxyUrl: "ProxyUrl",
    /** The verify egress proxy's URL (NIC-1321). Only with verify runs on and `verify.hosts`. */
    verifyProxyUrl: "VerifyProxyUrl",
    /** The verify setup proxy's URL (NIC-1382). Only with verify runs on. */
    verifySetupProxyUrl: "VerifySetupProxyUrl",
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
    /**
     * The verify setup tasks' definitions, as JSON from base image name to ARN, and their
     * security group (NIC-1382). Only with verify runs on.
     */
    verifySetupTaskDefinitionArns: "VerifySetupTaskDefinitionArns",
    verifySetupSecurityGroupId: "VerifySetupSecurityGroupId",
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
   * Builds the sandbox image with the Grok Build CLI when its checksum isn't recorded. The same as
   * `LGTMOOSE_ALLOW_UNVERIFIED_GROK_BUILD=1`; without either, a grok-build provider fails synth
   * while the image architecture's checksum in packages/harness/src/version.ts is empty.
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
 * The two `<style>` elements Radix Select (@radix-ui/react-select 2.4.1, with
 * react-remove-scroll-bar 2.3.8) adds while a select is open, by the SHA-256 of their text: its
 * scroll lock, as it writes it when the page has no classic scrollbar, and its viewport's
 * scrollbar hiding. An open dialog (@radix-ui/react-dialog, the dashboard's drawer) adds the same
 * scroll lock. app.css repeats the lock, so the page still can't scroll when the first
 * doesn't match. A test in apps/dashboard (src/csp.test.tsx) renders them and checks each.
 */
const DASHBOARD_STYLE_HASHES = [
  "'sha256-nzTgYzXYDNe6BAHiiI7NNlfK8n/auuOAhh2t92YvuXo='",
  "'sha256-441zG27rExd4/il+NvIqyL8zFx5XmyNQtE381kSkUJk='",
] as const;

/**
 * The dashboard's Content-Security-Policy, on every response, the page and the API: scripts,
 * styles and fonts from its own origin only (the page has no inline script or style; the only
 * inline styles allowed are Radix's two, by hash), no framing, no plugins, and the API the
 * only place it connects to. Sign-in leaves by navigation, which CSP doesn't restrict. CloudFront
 * sends it on AWS and the dashboard server under docker compose.
 */
export const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  `style-src 'self' ${DASHBOARD_STYLE_HASHES.join(" ")}`,
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
