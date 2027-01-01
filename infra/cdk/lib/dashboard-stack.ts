import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ArnFormat,
  AssetHashType,
  CfnOutput,
  DockerImage,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import { HttpApi, HttpMethod, HttpStage } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import type { ICertificate } from "aws-cdk-lib/aws-certificatemanager";
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  Function as CloudFrontFunction,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  HttpVersion,
  OriginProtocolPolicy,
  OriginRequestPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin, S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import type { ISecurityGroup, IVpc, SubnetSelection } from "aws-cdk-lib/aws-ec2";
import { Effect, Policy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { IKey } from "aws-cdk-lib/aws-kms";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import { BlockPublicAccess, Bucket, BucketEncryption, type IBucket } from "aws-cdk-lib/aws-s3";
import type { AssetOptions } from "aws-cdk-lib/aws-s3-assets";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { Secret, type ISecret } from "aws-cdk-lib/aws-secretsmanager";
import type { IQueue } from "aws-cdk-lib/aws-sqs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import {
  DASHBOARD_CSP,
  FEEDBACK_REPORT_KEY,
  VERIFY_PLAN_KEY_PATTERN,
  PERSON_CREDENTIAL_KIND,
  PERSON_RECOVERY_DAYS,
  PERSON_CREDENTIAL_TAGS,
  PERSON_SECRET_PREFIX,
  RUNTIME_FILE_ENV,
  SECRET_NAMES,
  STACK_OUTPUTS,
  VERIFY_ENVIRONMENT_KIND,
  VERIFY_ENVIRONMENT_TAGS,
  VERIFY_RECOVERY_DAYS,
  VERIFY_RUNS_ENV,
  VERIFY_SECRET_PREFIX,
  VERIFY_SETTING_PREFIX,
  verifyRunsEnv,
  type DeployConfig,
} from "@lgtmoose/config";
import { TENANT_PREFIX } from "@lgtmoose/pipeline";

import { checkEnvironmentSize, lgtmooseFunction, type LambdaEntry } from "./lambda.js";
import { TENANT_PRINCIPAL_TAG } from "./tenant-iam.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DASHBOARD_HANDLER = join(REPO_ROOT, "apps/control/src/dashboard-lambda.ts");
const SITE_BUILD = join(REPO_ROOT, "apps/dashboard/scripts/build.mjs");

function siteAssetFor(buildScript: string): AssetOptions {
  return {
    assetHashType: AssetHashType.OUTPUT,
    bundling: {
      // Never used: the site builds locally with the workspace's esbuild.
      image: DockerImage.fromRegistry("node:24-slim"),
      local: {
        tryBundle(outputDir: string) {
          execFileSync(process.execPath, [buildScript, outputDir], { stdio: "inherit" });
          return true;
        },
      },
    },
  };
}

/**
 * The site's asset: built locally, and hashed by its output, not its sources. The bundle takes in
 * code from outside apps/dashboard (@lgtmoose/core's agent markdown, NIC-1142), so a change there
 * changes the output and redeploys the site; esbuild's minified output is deterministic, so an
 * unchanged site keeps its hash.
 */
export const SITE_ASSET: AssetOptions = siteAssetFor(SITE_BUILD);

/** The site's font files (apps/dashboard/src/fonts, built into fonts/), as an S3 sync filter. */
const SITE_FONTS = "fonts/*.woff2";

/** Where the dashboard API reads the dashboard's own origin (written once CloudFront exists). */
export const ORIGIN_PARAMETER_NAME = "/lgtmoose/dashboard/origin";

/**
 * Served on every dashboard response, the page and the API (see `DASHBOARD_CSP` in
 * @lgtmoose/config, which the compose dashboard server sends too).
 */
export { DASHBOARD_CSP };

export interface DashboardStackProps extends StackProps {
  vpc: IVpc;
  /** Subnets with a route to GitHub (through NAT) and to the database. */
  apiSubnets: SubnetSelection;
  /** The control security group: it may reach the database. */
  apiSecurityGroup: ISecurityGroup;
  databaseSecret: ISecret;
  databaseName: string;
  /**
   * Holds the feedback report and each head's verification plan; the API may read those keys and
   * nothing else.
   */
  artifactBucket: IBucket;
  /**
   * GitHub orgs or users allowed to sign in. May be empty when `multiTenant` is true.
   */
  allowedOrgs: readonly string[];
  /** The deploy config's `budgets` (NIC-1079), shown against spend on the Usage page. */
  budgets?: DeployConfig["budgets"];
  logRetention: RetentionDays;
  /**
   * The deploy config's other runtime sections (`runtimeFileOf`, NIC-1408): the values the
   * Settings page shows and checks overrides against. Among them shadow mode: once it's off, the
   * dashboard stops counting findings raised in shadow mode that were never posted and nobody
   * answered (NIC-1141). Left out: the schema's defaults, shadow mode on.
   */
  runtimeFile?: Record<string, unknown>;
  /**
   * The config's personal providers (`chainConfigEnv`, NIC-1230): the Contributors page shows a
   * row and a form for each. Left out: personal credentials off.
   */
  personalProvidersEnv?: string;
  /**
   * The deployment's `verify.repos` (NIC-1875), set only when verify runs are on: the dashboard
   * may then write, but never read, those repositories' verify environments. Left out: verify
   * runs off, and the stack is as before. Not with `multiTenant`, where the dashboard refuses
   * verify environments.
   */
  verifyRepos?: readonly string[];
  /** Multi-tenant Cloud mode: scopes artifact bucket reads to `tenants/*` with KMS context. */
  multiTenant?: boolean;
  /** Gateway FIFO job queue used only in multi-tenant Cloud mode for onboarding sample reviews. */
  jobQueue?: IQueue;
  /** Customer-managed KMS key encrypting S3 artifacts when `multiTenant` is enabled. */
  artifactEncryptionKey?: IKey;
  /** Optional custom domain names for the CloudFront distribution (e.g. `["app.lgtmoose.dev"]`). */
  domainNames?: readonly string[];
  /** ACM certificate (in `us-east-1`) matching `domainNames`. Required with `domainNames`. */
  certificate?: ICertificate;
  /** Override the dashboard API Lambda handler entry or prebuilt `Code` asset. */
  dashboardHandler?: LambdaEntry;
  /** Prebuilt static site output directory (skips running `apps/dashboard/scripts/build.mjs`). */
  dashboardSiteDir?: string;
  /** Override the dashboard site source directory (defaults to `apps/dashboard`). */
  dashboardSiteSourceDir?: string;
  /** Override the dashboard site build script when building from source. */
  dashboardSiteBuildScript?: string;
}

/**
 * The dashboard (NIC-840): a static site in a private S3 bucket behind CloudFront, and its own
 * HTTP API and Lambda, served by the same distribution at `/api/*`. One origin for the browser,
 * so there's no CORS and the session cookie is first-party.
 *
 * The API Lambda is separate from the internet-facing gateway and holds only what it needs: the
 * database, the App's OAuth client (`SECRET_NAMES.githubAppOAuth`, never the App's private key)
 * and a signing key this stack generates. It may also write and describe people's own Claude
 * tokens (`lgtmoose/person/*`, NIC-1231), never read one.
 */
export class DashboardStack extends Stack {
  readonly apiFunction: LambdaFunction;
  readonly distribution: Distribution;
  readonly siteBucket: Bucket;

  constructor(scope: Construct, id: string, props: DashboardStackProps) {
    super(scope, id, props);
    const multiTenant = props.multiTenant === true;
    if (!multiTenant && props.allowedOrgs.length === 0) {
      throw new Error("DashboardStack needs an allowed org");
    }
    const domainNames = props.domainNames ?? [];
    if (domainNames.some((domain) => domain.trim() === "")) {
      throw new Error("DashboardStack domainNames must be non-empty hostnames");
    }
    if (domainNames.length > 0 && props.certificate === undefined) {
      throw new Error(
        "DashboardStack domainNames require a CloudFront ACM certificate (us-east-1)",
      );
    }
    if (domainNames.length === 0 && props.certificate !== undefined) {
      throw new Error("DashboardStack certificate requires at least one domainName");
    }
    if (multiTenant && props.verifyRepos !== undefined) {
      throw new Error("DashboardStack verifyRepos isn't for a multi-tenant deployment");
    }

    const oauthSecret = Secret.fromSecretNameV2(
      this,
      "GithubAppOAuthSecret",
      SECRET_NAMES.githubAppOAuth,
    );
    const signingKey = new Secret(this, "SigningKey", {
      description: "Signs the LGTMoose dashboard's sign-in cookie. Generated; never leaves AWS.",
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.apiFunction = lgtmooseFunction(this, "DashboardApiFunction", {
      entry: props.dashboardHandler ?? DASHBOARD_HANDLER,
      description: "The LGTMoose dashboard's API: sign-in, findings and review runs.",
      memorySize: 256,
      timeout: Duration.seconds(20),
      vpc: props.vpc,
      vpcSubnets: props.apiSubnets,
      securityGroups: [props.apiSecurityGroup],
      environment: {
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        OAUTH_SECRET_ID: SECRET_NAMES.githubAppOAuth,
        SIGNING_KEY_SECRET_ARN: signingKey.secretArn,
        ORIGIN_PARAMETER_NAME,
        ALLOWED_ORGS: props.allowedOrgs.join(","),
        ...(multiTenant ? { MULTI_TENANT: "true", LGTMOOSE_AWS_ACCOUNT_ID: this.account } : {}),
        ...(multiTenant && props.artifactEncryptionKey !== undefined
          ? { ARTIFACT_KMS_KEY_ID: props.artifactEncryptionKey.keyArn }
          : {}),
        ...(multiTenant && props.jobQueue !== undefined
          ? { JOB_QUEUE_URL: props.jobQueue.queueUrl }
          : {}),
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        // The spend caps, for the Usage page (NIC-1079).
        LGTMOOSE_BUDGETS: JSON.stringify(props.budgets ?? {}),
        [RUNTIME_FILE_ENV]: JSON.stringify(props.runtimeFile ?? {}),
        // The Contributors page (NIC-1231): whether stored tokens are used.
        LGTMOOSE_PERSONAL_CREDENTIALS: String(props.personalProvidersEnv !== undefined),
        ...(props.personalProvidersEnv === undefined
          ? {}
          : { LGTMOOSE_PERSONAL_PROVIDERS: props.personalProvidersEnv }),
        // The repositories whose verify environments owners may manage here (NIC-1875), as the
        // control task gets them: no hosts. Set only when verify runs are on.
        ...(props.verifyRepos === undefined
          ? {}
          : { [VERIFY_RUNS_ENV]: verifyRunsEnv({ repos: props.verifyRepos, hosts: [] }) }),
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: { externalModules: ["pg-native"] },
      logGroup: new LogGroup(this, "DashboardApiLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    // It reads the personal providers too: fails synth past Lambda's 4 KB, as the broker does.
    // With verify runs on, the repositories as well.
    checkEnvironmentSize(
      this.apiFunction,
      "dashboard API",
      ...(props.verifyRepos === undefined
        ? []
        : [
            "Fewer providers or shorter ids and models, or fewer or shorter verify.repos, in lgtmoose.config.ts bring it under.",
          ]),
    );
    props.databaseSecret.grantRead(this.apiFunction);
    oauthSecret.grantRead(this.apiFunction);
    signingKey.grantRead(this.apiFunction);
    if (props.multiTenant === true) {
      if (props.jobQueue !== undefined) {
        props.jobQueue.grantSendMessages(this.apiFunction);
      }
      const tenantPattern = (pattern: string) => `${TENANT_PREFIX}*/${pattern}`;
      this.apiFunction.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetBucket*", "s3:GetObject*", "s3:List*"],
          resources: [
            props.artifactBucket.bucketArn,
            props.artifactBucket.arnForObjects(tenantPattern(FEEDBACK_REPORT_KEY)),
            props.artifactBucket.arnForObjects(tenantPattern(VERIFY_PLAN_KEY_PATTERN)),
            props.artifactBucket.arnForObjects(tenantPattern("exports/*")),
          ],
        }),
      );
      this.apiFunction.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:PutObject*"],
          resources: [props.artifactBucket.arnForObjects(tenantPattern("exports/*"))],
        }),
      );
      if (props.artifactEncryptionKey !== undefined) {
        this.apiFunction.addToRolePolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
            resources: [props.artifactEncryptionKey.keyArn],
            conditions: { Null: { [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: "false" } },
          }),
        );
      }
      // Owner-only BYO credential sealing & Bedrock connection verification (NIC-1564):
      // scoped strictly to `lgtmoose/tenant/*` and external customer roles with tenant ExternalId.
      const byoSecrets = this.formatArn({
        service: "secretsmanager",
        resource: "secret",
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        resourceName: "lgtmoose/tenant/*",
      });
      const ticketSecrets = this.formatArn({
        service: "secretsmanager",
        resource: "secret",
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        resourceName: "lgtmoose/cloud/tenants/*/tickets/*",
      });
      this.apiFunction.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "secretsmanager:CreateSecret",
            "secretsmanager:PutSecretValue",
            "secretsmanager:UpdateSecret",
            "secretsmanager:TagResource",
            "secretsmanager:GetSecretValue",
            "secretsmanager:DescribeSecret",
            "secretsmanager:DeleteSecret",
          ],
          resources: [byoSecrets],
        }),
      );
      this.apiFunction.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "secretsmanager:CreateSecret",
            "secretsmanager:PutSecretValue",
            "secretsmanager:UpdateSecret",
            "secretsmanager:TagResource",
            "secretsmanager:GetSecretValue",
            "secretsmanager:DescribeSecret",
            "secretsmanager:DeleteSecret",
          ],
          resources: [ticketSecrets],
        }),
      );
      this.apiFunction.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["sts:AssumeRole"],
          resources: ["arn:aws:iam::*:role/*"],
          conditions: {
            StringLike: { "sts:ExternalId": "lgtmoose-*" },
          },
        }),
      );
    } else {
      // The acceptance report only: not transcripts, run data or anything else in the bucket.
      props.artifactBucket.grantRead(this.apiFunction, FEEDBACK_REPORT_KEY);
      // Each head's verification plan, for `lgtmoose plan` (NIC-1284): those keys and no others.
      props.artifactBucket.grantRead(this.apiFunction, VERIFY_PLAN_KEY_PATTERN);
    }
    // People's own Claude tokens (NIC-1231): the token form creates, replaces, tags and removes
    // `lgtmoose/person/*` secrets, and the Contributors page describes them. Never a value: no
    // GetSecretValue here, and an explicit deny in case another policy ever grants one. Which
    // person's secret a request may touch is decided in code: only the session's own user ID.
    const personSecrets = this.formatArn({
      service: "secretsmanager",
      resource: "secret",
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      resourceName: `${PERSON_SECRET_PREFIX}*`,
    });
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        // What `secretsManagerPersonStore` (@lgtmoose/person-credentials) calls: replace a value
        // (UpdateSecret), restore one stored again within its recovery window, remove one, and
        // describe one (its current version's creation date: ListSecretVersionIds, no values).
        actions: [
          "secretsmanager:DescribeSecret",
          "secretsmanager:ListSecretVersionIds",
          "secretsmanager:UpdateSecret",
          "secretsmanager:DeleteSecret",
          "secretsmanager:RestoreSecret",
        ],
        resources: [personSecrets],
      }),
    );
    // Only as a person credential: a new secret, and any tags written, must carry the kind tag.
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["secretsmanager:CreateSecret", "secretsmanager:TagResource"],
        resources: [personSecrets],
        conditions: {
          StringEquals: {
            [`aws:RequestTag/${PERSON_CREDENTIAL_TAGS.kind}`]: PERSON_CREDENTIAL_KIND,
          },
        },
      }),
    );
    // A store that tagged a new auth method on a secret that had none, when its value then
    // doesn't land, takes that tag off again: that tag only.
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["secretsmanager:UntagResource"],
        resources: [personSecrets],
        conditions: {
          "ForAllValues:StringEquals": { "aws:TagKeys": [PERSON_CREDENTIAL_TAGS.auth] },
        },
      }),
    );
    // A removal takes AWSPREVIOUS off the removed token's version, and that stage only
    // (`secretsmanager:VersionStage` is the stage the call moves): never AWSCURRENT, which would
    // make a removed token's version current again. Denied outright too, whatever else grants it.
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["secretsmanager:UpdateSecretVersionStage"],
        resources: [personSecrets],
        conditions: { StringEquals: { "secretsmanager:VersionStage": "AWSPREVIOUS" } },
      }),
    );
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        actions: ["secretsmanager:UpdateSecretVersionStage"],
        resources: [personSecrets],
        conditions: { StringEquals: { "secretsmanager:VersionStage": "AWSCURRENT" } },
      }),
    );
    // A removal is always recoverable: never forced, and never with less than the store's 7 days.
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        actions: ["secretsmanager:DeleteSecret"],
        resources: [personSecrets],
        conditions: { Bool: { "secretsmanager:ForceDeleteWithoutRecovery": "true" } },
      }),
    );
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        actions: ["secretsmanager:DeleteSecret"],
        resources: [personSecrets],
        conditions: {
          NumericLessThan: { "secretsmanager:RecoveryWindowInDays": String(PERSON_RECOVERY_DAYS) },
        },
      }),
    );
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [personSecrets],
      }),
    );
    if (props.verifyRepos !== undefined) this.grantVerifyEnvironmentWrites();
    // By ARN, not by the parameter resource: the parameter needs CloudFront, which needs the API.
    this.apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          this.formatArn({
            service: "ssm",
            resource: "parameter",
            resourceName: ORIGIN_PARAMETER_NAME.slice(1),
          }),
        ],
      }),
    );

    // No CORS: the browser reaches this API only through the dashboard's own origin.
    const api = new HttpApi(this, "DashboardApi", {
      description: "LGTMoose dashboard API, served by the dashboard's CloudFront distribution",
      createDefaultStage: false,
    });
    new HttpStage(this, "DashboardApiStage", {
      httpApi: api,
      stageName: "$default",
      autoDeploy: true,
      throttle: { rateLimit: 10, burstLimit: 20 },
    });
    api.addRoutes({
      path: "/api/{proxy+}",
      // PUT and DELETE change a runtime setting (NIC-1408). No PATCH.
      methods: [HttpMethod.GET, HttpMethod.POST, HttpMethod.PUT, HttpMethod.DELETE],
      integration: new HttpLambdaIntegration("DashboardApiIntegration", this.apiFunction),
    });

    this.siteBucket = new Bucket(this, "SiteBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Built from the repository on every deploy: nothing in it to keep.
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const headers = new ResponseHeadersPolicy(this, "DashboardHeaders", {
      comment: "LGTMoose dashboard security headers",
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: DASHBOARD_CSP, override: true },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(730),
          includeSubdomains: true,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
      // The site's files keep their names from one release to the next, so browsers check for a
      // new one each time, and get a 304 when there is none. Only browsers see this: CloudFront
      // caches by the bucket's headers, which have none, until a deployment clears its cache. The
      // API's own `no-store` stays.
      customHeadersBehavior: {
        customHeaders: [{ header: "cache-control", value: "no-cache", override: false }],
      },
    });

    const spaPathFn = new CloudFrontFunction(this, "SpaPathRewrite", {
      comment: "Rewrites allowlisted dashboard SPA routes to /index.html for History API routing.",
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(
        [
          "var SPA_ROUTES = {",
          '  "/welcome": true,',
          '  "/repos": true,',
          '  "/findings": true,',
          '  "/runs": true,',
          '  "/learnings": true,',
          '  "/bootstrap": true,',
          '  "/usage": true,',
          '  "/acceptance": true,',
          '  "/contributors": true,',
          '  "/settings": true,',
          '  "/signed-out": true',
          "};",
          "function handler(event) {",
          "  var req = event.request;",
          "  var uri = req.uri;",
          '  if (uri.length > 1 && uri.endsWith("/")) {',
          "    uri = uri.slice(0, -1);",
          "  }",
          "  if (SPA_ROUTES[uri]) {",
          '    req.uri = "/index.html";',
          "  }",
          "  return req;",
          "}",
        ].join("\n"),
      ),
    });

    this.distribution = new Distribution(this, "Distribution", {
      comment: "LGTMoose dashboard",
      defaultRootObject: "index.html",
      httpVersion: HttpVersion.HTTP2_AND_3,
      priceClass: PriceClass.PRICE_CLASS_100,
      ...(domainNames.length === 0 ? {} : { domainNames: [...domainNames] }),
      ...(props.certificate === undefined ? {} : { certificate: props.certificate }),
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(this.siteBucket),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        functionAssociations: [
          {
            eventType: FunctionEventType.VIEWER_REQUEST,
            function: spaPathFn,
          },
        ],
      },
      additionalBehaviors: {
        "/api/*": {
          origin: new HttpOrigin(`${api.apiId}.execute-api.${this.region}.${this.urlSuffix}`, {
            protocolPolicy: OriginProtocolPolicy.HTTPS_ONLY,
          }),
          viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: AllowedMethods.ALLOW_ALL,
          cachePolicy: CachePolicy.CACHING_DISABLED,
          // Cookies, the query and headers such as Origin reach the API; Host is the API's own.
          originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: headers,
        },
      },
    });

    const siteSource = () => {
      if (props.dashboardSiteDir !== undefined) {
        return Source.asset(props.dashboardSiteDir);
      }
      const sourceDir = props.dashboardSiteSourceDir ?? join(REPO_ROOT, "apps/dashboard");
      const assetOptions =
        props.dashboardSiteBuildScript === undefined
          ? SITE_ASSET
          : siteAssetFor(props.dashboardSiteBuildScript);
      return Source.asset(sourceDir, assetOptions);
    };

    // The fonts go first, on their own, with their content type: the deployment guesses each
    // file's type from its extension, and Python 3.13, which its Lambda runs, has none built in
    // for .woff2. The site's own deployment then leaves them alone (it doesn't prune them) and
    // clears CloudFront's cache.
    const fonts = new BucketDeployment(this, "SiteFontsDeployment", {
      sources: [siteSource()],
      destinationBucket: this.siteBucket,
      exclude: ["*"],
      include: [SITE_FONTS],
      contentType: "font/woff2",
      prune: false,
    });
    const site = new BucketDeployment(this, "SiteDeployment", {
      sources: [siteSource()],
      destinationBucket: this.siteBucket,
      exclude: [SITE_FONTS],
      distribution: this.distribution,
      distributionPaths: ["/*"],
    });
    site.node.addDependency(fonts);
    // The API goes before the page, so a new page doesn't ask an old API for what it doesn't have.
    // An old page can still meet the new API: a tab stays open.
    site.node.addDependency(this.apiFunction);

    const primaryDomain = domainNames[0];
    const origin =
      primaryDomain !== undefined
        ? `https://${primaryDomain}`
        : `https://${this.distribution.distributionDomainName}`;
    new StringParameter(this, "OriginParameter", {
      parameterName: ORIGIN_PARAMETER_NAME,
      stringValue: origin,
      description: "The LGTMoose dashboard's origin, for its API's sign-in and request checks.",
    });

    new CfnOutput(this, STACK_OUTPUTS.dashboard.dashboardUrl, {
      value: origin,
      description: "Open the dashboard here.",
    });
    new CfnOutput(this, STACK_OUTPUTS.dashboard.oauthCallbackUrl, {
      value: `${origin}/api/auth/callback`,
      description: "Add this as a callback URL in the GitHub App's settings.",
    });
  }

  /**
   * Verify environments (NIC-1875): the dashboard's routes set, list and remove them through
   * `awsVerifyEnvStore` (@lgtmoose/verify-environments), and this grants what that store sends,
   * on `lgtmoose/verify/*` only, and the settings' parameters under `/lgtmoose/verify/`
   * (NIC-1910). Never a secret's value: no GetSecretValue here, and an explicit deny in
   * case another policy ever grants one, so the control task stays the only reader. In a policy
   * of its own, so with verify runs off the role's default policy is as before.
   */
  private grantVerifyEnvironmentWrites(): void {
    const verifySecrets = this.formatArn({
      service: "secretsmanager",
      resource: "secret",
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      resourceName: `${VERIFY_SECRET_PREFIX}*`,
    });
    const role = this.apiFunction.role;
    if (role === undefined) throw new Error("the dashboard API has no role");
    new Policy(this, "VerifyEnvironmentsPolicy", {
      roles: [role],
      statements: [
        // `put` replaces a value (PutSecretValue), restores one scheduled for deletion and, when
        // the new value then fails, schedules it again; `remove` schedules a deletion; `state`
        // describes one. None of these returns a value.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "secretsmanager:PutSecretValue",
            "secretsmanager:DescribeSecret",
            "secretsmanager:RestoreSecret",
            "secretsmanager:DeleteSecret",
          ],
          resources: [verifySecrets],
        }),
        // Only as a verify environment: a new secret, and any tags written, carry the kind tag
        // the store writes (`verifyEnvironmentTags`).
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:CreateSecret", "secretsmanager:TagResource"],
          resources: [verifySecrets],
          conditions: {
            StringEquals: {
              [`aws:RequestTag/${VERIFY_ENVIRONMENT_TAGS.kind}`]: VERIFY_ENVIRONMENT_KIND,
            },
          },
        }),
        // `list` reads names and tags, never values. ListSecrets can't be scoped to a resource
        // (an AWS limitation), so it shows the names and tags of every secret in the account.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:ListSecrets"],
          resources: ["*"],
        }),
        // A removal is always recoverable: never forced, and never with less than 7 days.
        new PolicyStatement({
          effect: Effect.DENY,
          actions: ["secretsmanager:DeleteSecret"],
          resources: [verifySecrets],
          conditions: { Bool: { "secretsmanager:ForceDeleteWithoutRecovery": "true" } },
        }),
        new PolicyStatement({
          effect: Effect.DENY,
          actions: ["secretsmanager:DeleteSecret"],
          resources: [verifySecrets],
          conditions: {
            NumericLessThan: {
              "secretsmanager:RecoveryWindowInDays": String(VERIFY_RECOVERY_DAYS),
            },
          },
        }),
        // Settings (NIC-1910): public values, one `String` parameter each under
        // `/lgtmoose/verify/`, which the dashboard lists with their values, writes and deletes
        // (`awsVerifySettingStore`). Secret variables are secrets under `lgtmoose/verify/*`,
        // created and tagged with the kind tag, so the statements above cover them.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ssm:GetParametersByPath", "ssm:PutParameter", "ssm:DeleteParameter"],
          resources: [
            this.formatArn({
              service: "ssm",
              resource: "parameter",
              resourceName: `${VERIFY_SETTING_PREFIX.slice(1)}*`,
            }),
          ],
        }),
        // Never read. BatchGetSecretValue needs GetSecretValue on each secret too, so this
        // denies batch reads of them as well.
        new PolicyStatement({
          effect: Effect.DENY,
          actions: ["secretsmanager:GetSecretValue"],
          resources: [verifySecrets],
        }),
      ],
    });
  }
}
