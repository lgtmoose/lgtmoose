import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AssetHashType, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Certificate, CertificateValidation } from "aws-cdk-lib/aws-certificatemanager";
import { Code } from "aws-cdk-lib/aws-lambda";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  FEEDBACK_REPORT_KEY,
  PERSON_SECRET_PREFIX,
  RUNTIME_FILE_ENV,
  VERIFY_PLAN_KEY_PATTERN,
  SECRET_NAMES,
  STACK_OUTPUTS,
  VERIFY_RUNS_ENV,
  parseDeployConfig,
  verifyRunsEnv,
} from "@lgtmoose/config";
import { DASHBOARD_PAGES } from "@lgtmoose/control/dashboard-pages";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import {
  DASHBOARD_CSP,
  DashboardStack,
  ORIGIN_PARAMETER_NAME,
  SITE_ASSET,
} from "./dashboard-stack.js";
import { appWithoutBundling } from "./test-utils.js";

const SITE_BUILD_SCRIPT = fileURLToPath(
  new URL("../../../apps/dashboard/scripts/build.mjs", import.meta.url),
);

function synth(dashboard?: boolean) {
  const config = parseDeployConfig({
    allowedOrgs: ["lgtmoose"],
    providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
    ...(dashboard === undefined ? {} : { dashboard }),
  });
  return buildApp(config, appWithoutBundling());
}

const built = synth();
if (built.dashboard === undefined) throw new Error("no dashboard stack");
const template = Template.fromStack(built.dashboard);

/** Every action and resource the dashboard API's role is granted, as JSON text. */
function apiRolePolicies(): string {
  const policies = template.findResources("AWS::IAM::Policy");
  return JSON.stringify(
    Object.values(policies).filter((policy) =>
      JSON.stringify(policy.Properties?.Roles ?? []).includes("DashboardApiFunction"),
    ),
  );
}

describe("DashboardStack", () => {
  it("hashes the site by its built output, which is the same build to build (NIC-1142)", async () => {
    // The bundle takes in @lgtmoose/core's agent markdown: a source hash of apps/dashboard alone
    // wouldn't change when that does, and the site wouldn't redeploy.
    expect(SITE_ASSET.assetHashType).toBe(AssetHashType.OUTPUT);
    const root = await mkdtemp(join(tmpdir(), "lgtmoose-site-"));
    try {
      const build = async (name: string) => {
        const out = join(root, name);
        execFileSync(process.execPath, [SITE_BUILD_SCRIPT, out], { stdio: "ignore" });
        return readFile(join(out, "app.js"), "utf8");
      };
      const first = await build("a");
      expect(await build("b")).toBe(first);
      // The core formatter is in the bundle, so a change to it changes the output.
      expect(first).toContain("findings ack");
      // The fonts and their licences are in the build (NIC-1498).
      expect((await readdir(join(root, "a", "fonts"))).sort()).toEqual([
        "inter-OFL.txt",
        "inter-latin-wght-normal.woff2",
        "jetbrains-mono-OFL.txt",
        "jetbrains-mono-latin-wght-normal.woff2",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("is part of the app by default, and left out with dashboard: false", () => {
    expect(built.dashboard).toBeDefined();
    expect(synth(false).dashboard).toBeUndefined();
  });

  it("keeps the site in a private, encrypted bucket that only CloudFront reads", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: Match.anyValue(),
    });
    template.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
  });

  it("serves the page and the API from one HTTPS origin, never caching the API", () => {
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: "index.html",
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: "redirect-to-https" }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: "/api/*",
            ViewerProtocolPolicy: "https-only",
            // Managed CachingDisabled and AllViewerExceptHostHeader.
            CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
            OriginRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
          }),
        ],
      }),
    });
  });

  it("sends strict security headers on every response", () => {
    expect(DASHBOARD_CSP).toContain("script-src 'self'");
    expect(DASHBOARD_CSP).toContain("frame-ancestors 'none'");
    expect(DASHBOARD_CSP).not.toContain("unsafe-inline");
    // Fonts from the site itself (NIC-1498), and inline styles only by hash: Radix Select's two.
    expect(DASHBOARD_CSP).toContain("font-src 'self'");
    expect(DASHBOARD_CSP).toMatch(
      /(^|; )style-src 'self' 'sha256-[A-Za-z0-9+/]{43}=' 'sha256-[A-Za-z0-9+/]{43}='(;|$)/,
    );
    template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: { ContentSecurityPolicy: DASHBOARD_CSP, Override: true },
          FrameOptions: { FrameOption: "DENY", Override: true },
          ContentTypeOptions: { Override: true },
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 63_072_000 }),
        }),
      }),
    });
    const distribution = JSON.stringify(template.findResources("AWS::CloudFront::Distribution"));
    // Both behaviors use the policy.
    expect(distribution.match(/ResponseHeadersPolicyId/g)).toHaveLength(2);
  });

  it("has browsers check for new files, without replacing the API's no-store or the edge's cache", () => {
    template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: Match.objectLike({
        CustomHeadersConfig: {
          Items: [{ Header: "cache-control", Value: "no-cache", Override: false }],
        },
      }),
    });
    // Set on the bucket's files, it would make CloudFront ask the bucket for each request too.
    for (const deployment of Object.values(template.findResources("Custom::CDKBucketDeployment"))) {
      expect(deployment.Properties?.SystemMetadata ?? {}).not.toHaveProperty("cache-control");
    }
  });

  it("deploys the fonts first, as font/woff2, and the rest of the site without pruning them", () => {
    const deployments = template.findResources("Custom::CDKBucketDeployment");
    const byId = (id: string) =>
      Object.entries(deployments).find(([logicalId]) => logicalId.startsWith(id))?.[1];
    const fonts = byId("SiteFontsDeployment");
    const site = byId("SiteDeployment");
    expect(fonts?.Properties).toMatchObject({
      Exclude: ["*"],
      Include: ["fonts/*.woff2"],
      SystemMetadata: { "content-type": "font/woff2" },
      Prune: false,
    });
    expect(fonts?.Properties).not.toHaveProperty("DistributionId");
    expect(site?.Properties).toMatchObject({ Exclude: ["fonts/*.woff2"], Prune: true });
    expect(site?.Properties).toHaveProperty("DistributionId");
    expect(JSON.stringify(site?.DependsOn)).toContain("SiteFontsDeployment");
  });

  // `fromStack` refuses a template with a dependency cycle.
  it.each(["lean", "standard", "cloud"])(
    "updates the API before it publishes the site, in the %s profile (NIC-2725)",
    (profile) => {
      const config = parseDeployConfig({
        profile,
        allowedOrgs: ["lgtmoose"],
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
      });
      const { dashboard } = buildApp(config, appWithoutBundling());
      if (dashboard === undefined) throw new Error("no dashboard stack");
      const resources = Template.fromStack(dashboard);
      const idOf = (type: string, start: string) =>
        Object.keys(resources.findResources(type)).find((id) => id.startsWith(start));
      const site = idOf("Custom::CDKBucketDeployment", "SiteDeployment") ?? "";
      const deployments = resources.findResources("Custom::CDKBucketDeployment");
      expect(deployments[site]?.DependsOn).toContain(
        idOf("AWS::Lambda::Function", "DashboardApiFunction"),
      );
    },
  );

  it("has its own API with no CORS, only GET, POST, PUT and DELETE under /api, throttled", () => {
    template.hasResourceProperties("AWS::ApiGatewayV2::Api", {
      CorsConfiguration: Match.absent(),
    });
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route")).map(
      (route) => route.Properties?.RouteKey as string,
    );
    expect(routes.sort()).toEqual([
      "DELETE /api/{proxy+}",
      "GET /api/{proxy+}",
      "POST /api/{proxy+}",
      "PUT /api/{proxy+}",
    ]);
    template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
    });
  });

  it("gives the API Lambda the database, the OAuth client and its signing key, never the App's key", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          OAUTH_SECRET_ID: SECRET_NAMES.githubAppOAuth,
          ORIGIN_PARAMETER_NAME,
          ALLOWED_ORGS: "lgtmoose",
        }),
      },
      VpcConfig: Match.anyValue(),
    });
    const policies = apiRolePolicies();
    expect(policies).toContain(SECRET_NAMES.githubAppOAuth);
    expect(policies).toContain("ssm:GetParameter");
    // The App secret's name pattern (six random characters after the name) appears nowhere.
    expect(policies).not.toContain(`secret:${SECRET_NAMES.githubApp}-??????`);
    expect(policies).not.toContain(SECRET_NAMES.githubWebhook);
    expect(policies).not.toContain("lgtmoose/provider/");
    expect(policies).not.toContain('"sqs:');
    expect(policies).not.toContain('"Action":"secretsmanager:*"');
  });

  it("gives the API the deploy file's runtime settings, which overrides go on top of (NIC-1408)", () => {
    const functions = template.findResources("AWS::Lambda::Function");
    const variables = Object.values(functions)
      .map((fn) => fn.Properties?.Environment?.Variables as Record<string, unknown> | undefined)
      .find((vars) => vars?.[RUNTIME_FILE_ENV] !== undefined);
    const file = JSON.parse(String(variables?.[RUNTIME_FILE_ENV])) as Record<string, unknown>;
    expect(file).toMatchObject({ shadow: true, reconcileIntervalMinutes: 30, maxExplanations: 5 });
    expect(file).not.toHaveProperty("budgets");
    expect(variables).not.toHaveProperty("LGTMOOSE_SHADOW");
  });

  it("lets the API read the feedback report and the heads' verification plans, nothing else in the artifact bucket", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: Match.objectLike({ ARTIFACT_BUCKET: Match.anyValue() }) },
      VpcConfig: Match.anyValue(),
    });
    // The person-secret pattern (NIC-1231) is the one wildcard, and it isn't in the bucket.
    const policies = apiRolePolicies().replaceAll(`${PERSON_SECRET_PREFIX}*`, "");
    expect(policies).toContain(`/${FEEDBACK_REPORT_KEY}`);
    // Each head's verification plan (NIC-1284), and nothing else under `runs/`.
    expect(policies).toContain(`/${VERIFY_PLAN_KEY_PATTERN}`);
    expect(policies.replaceAll(`/${VERIFY_PLAN_KEY_PATTERN}`, "")).not.toContain("/runs/");
    expect(policies).toContain("s3:GetObject");
    // No wildcard over the bucket's objects, and no writes.
    expect(policies).not.toMatch(/\/\*"/);
    expect(policies).not.toContain("s3:PutObject");
    expect(policies).not.toContain("s3:DeleteObject");
  });

  it("lets the API write and describe people's own Claude tokens, never read one (NIC-1231)", () => {
    const statements = Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((policy) =>
        JSON.stringify(policy.Properties?.Roles ?? []).includes("DashboardApiFunction"),
      )
      .flatMap(
        (policy) =>
          (policy.Properties?.PolicyDocument?.Statement ?? []) as {
            Effect: string;
            Action: string | string[];
            Resource: unknown;
            Condition?: unknown;
          }[],
      );
    const person = statements.filter((statement) =>
      JSON.stringify(statement.Resource).includes(`${PERSON_SECRET_PREFIX}*`),
    );
    const actions = (effect: string) =>
      person
        .filter((statement) => statement.Effect === effect)
        .flatMap((statement) => [statement.Action].flat())
        .sort();
    expect(actions("Allow")).toEqual([
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:ListSecretVersionIds",
      "secretsmanager:RestoreSecret",
      "secretsmanager:TagResource",
      "secretsmanager:UntagResource",
      "secretsmanager:UpdateSecret",
      "secretsmanager:UpdateSecretVersionStage",
    ]);
    // Untagging: the auth method's tag only.
    expect(
      person.find((statement) => [statement.Action].flat().includes("secretsmanager:UntagResource"))
        ?.Condition,
    ).toEqual({ "ForAllValues:StringEquals": { "aws:TagKeys": ["lgtmoose:auth"] } });
    expect(actions("Deny")).toEqual([
      "secretsmanager:DeleteSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:UpdateSecretVersionStage",
    ]);
    // Moving a stage: only AWSPREVIOUS, in a statement of its own, and never AWSCURRENT, which
    // would make a removed token's version current again.
    const staging = (effect: string) =>
      person.filter(
        (statement) =>
          statement.Effect === effect &&
          [statement.Action].flat().includes("secretsmanager:UpdateSecretVersionStage"),
      );
    expect(staging("Allow")).toHaveLength(1);
    expect([staging("Allow")[0]?.Action].flat()).toEqual([
      "secretsmanager:UpdateSecretVersionStage",
    ]);
    expect(staging("Allow")[0]?.Condition).toEqual({
      StringEquals: { "secretsmanager:VersionStage": "AWSPREVIOUS" },
    });
    expect(staging("Deny").map((statement) => statement.Condition)).toEqual([
      { StringEquals: { "secretsmanager:VersionStage": "AWSCURRENT" } },
    ]);
    // Never reading one, whatever else grants it.
    expect(
      person.find(
        (statement) =>
          statement.Effect === "Deny" &&
          [statement.Action].flat().includes("secretsmanager:GetSecretValue"),
      )?.Condition,
    ).toBeUndefined();
    // A removal stays recoverable for at least the store's 7 days: never forced, never shorter.
    const deleteDenials = person
      .filter(
        (statement) =>
          statement.Effect === "Deny" &&
          [statement.Action].flat().includes("secretsmanager:DeleteSecret"),
      )
      .map((statement) => statement.Condition);
    expect(deleteDenials).toEqual(
      expect.arrayContaining([
        { Bool: { "secretsmanager:ForceDeleteWithoutRecovery": "true" } },
        { NumericLessThan: { "secretsmanager:RecoveryWindowInDays": "7" } },
      ]),
    );
    expect(deleteDenials).toHaveLength(2);
    // A secret it creates, and any tags it writes, must say it's a person credential.
    const tagged = person.find((statement) =>
      [statement.Action].flat().includes("secretsmanager:CreateSecret"),
    );
    expect(
      [tagged?.Action]
        .flat()
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["secretsmanager:CreateSecret", "secretsmanager:TagResource"]);
    expect(tagged?.Condition).toEqual({
      StringEquals: { "aws:RequestTag/lgtmoose:kind": "person-credential" },
    });
    // Only that prefix: no other secret is written, and nothing at all is listed.
    for (const statement of statements) {
      const write = [statement.Action]
        .flat()
        .some((action) => /secretsmanager:(Create|Put|Update|Delete|Tag|Restore)/.test(action));
      if (write) expect(JSON.stringify(statement.Resource)).toContain(PERSON_SECRET_PREFIX);
    }
    expect(apiRolePolicies()).not.toContain("secretsmanager:ListSecrets");
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({ LGTMOOSE_PERSONAL_CREDENTIALS: "false" }),
      },
    });
  });

  it("lets the API write verify environments, never read one, only with verify runs on (NIC-1875)", () => {
    const verify = {
      enabled: true,
      repos: ["Acme/Web", "acme/api"],
      hosts: ["api.staging.example.com"],
      images: [
        {
          name: "node24",
          ref: `public.ecr.aws/docker/library/node:24-slim@sha256:${"a".repeat(64)}`,
        },
      ],
    };
    const config = (input: Record<string, unknown> = {}) =>
      parseDeployConfig({
        allowedOrgs: ["acme"],
        providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
        verify,
        ...input,
      });
    const on = Template.fromStack(buildApp(config(), appWithoutBundling()).dashboard!);
    // The repositories, lowercased, as the control task gets them: no hosts.
    on.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          [VERIFY_RUNS_ENV]: verifyRunsEnv({ repos: ["acme/web", "acme/api"], hosts: [] }),
        }),
      },
    });
    const statements = Object.values(on.findResources("AWS::IAM::Policy"))
      .filter((policy) =>
        JSON.stringify(policy.Properties?.Roles ?? []).includes("DashboardApiFunction"),
      )
      .flatMap(
        (policy) =>
          (policy.Properties?.PolicyDocument?.Statement ?? []) as {
            Effect: string;
            Action: string | string[];
            Resource: unknown;
            Condition?: unknown;
          }[],
      );
    const verifySecrets = statements.filter((statement) =>
      JSON.stringify(statement.Resource).includes("lgtmoose/verify/*"),
    );
    const actions = (effect: string) =>
      verifySecrets
        .filter((statement) => statement.Effect === effect)
        .flatMap((statement) => [statement.Action].flat())
        .sort();
    // What `awsVerifyEnvStore` and `awsVerifySecretStore` send (their tests list them), and
    // nothing that returns a secret's value; and the settings' parameters (NIC-1910).
    expect(actions("Allow")).toEqual([
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:PutSecretValue",
      "secretsmanager:RestoreSecret",
      "secretsmanager:TagResource",
      "ssm:DeleteParameter",
      "ssm:GetParametersByPath",
      "ssm:PutParameter",
    ]);
    // Settings only under `/lgtmoose/verify/`, and nothing else in SSM beyond the origin's read.
    const parameters = statements.filter((statement) =>
      [statement.Action].flat().some((action) => String(action).startsWith("ssm:")),
    );
    expect(parameters.map((statement) => JSON.stringify(statement.Resource))).toEqual([
      expect.stringContaining(":parameter/lgtmoose/dashboard/origin"),
      expect.stringContaining(":parameter/lgtmoose/verify/*"),
    ]);
    expect(
      parameters
        .flatMap((statement) => [statement.Action].flat())
        .filter((a) => a !== "ssm:GetParameter"),
    ).toEqual(["ssm:GetParametersByPath", "ssm:PutParameter", "ssm:DeleteParameter"]);
    // A secret it creates, and any tags it writes, must say it's a verify environment.
    const tagged = verifySecrets.find((statement) =>
      [statement.Action].flat().includes("secretsmanager:CreateSecret"),
    );
    expect(
      [tagged?.Action]
        .flat()
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["secretsmanager:CreateSecret", "secretsmanager:TagResource"]);
    expect(tagged?.Condition).toEqual({
      StringEquals: { "aws:RequestTag/lgtmoose:kind": "verify-environment" },
    });
    // Never read, whatever else grants it; a removal is never forced or shorter than 7 days.
    expect(actions("Deny")).toEqual([
      "secretsmanager:DeleteSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:GetSecretValue",
    ]);
    expect(
      verifySecrets
        .filter((statement) => statement.Effect === "Deny")
        .map((statement) => statement.Condition),
    ).toEqual(
      expect.arrayContaining([
        undefined,
        { Bool: { "secretsmanager:ForceDeleteWithoutRecovery": "true" } },
        { NumericLessThan: { "secretsmanager:RecoveryWindowInDays": "7" } },
      ]),
    );
    // Listing can't be scoped: the one statement on every resource, and it lists only.
    const everywhere = statements.filter((statement) => statement.Resource === "*");
    expect(everywhere).toEqual([
      { Action: "secretsmanager:ListSecrets", Effect: "Allow", Resource: "*" },
    ]);

    // Off, or multi-tenant (where the dashboard refuses verify environments): none of it.
    const multi = Template.fromStack(
      buildApp(
        config({
          profile: "cloud",
          providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
        }),
        appWithoutBundling(),
      ).dashboard!,
    );
    for (const off of [template, multi]) {
      const policies = JSON.stringify(off.findResources("AWS::IAM::Policy"));
      expect(policies).not.toContain("lgtmoose/verify/");
      expect(policies).not.toContain("secretsmanager:ListSecrets");
      expect(JSON.stringify(off.findResources("AWS::Lambda::Function"))).not.toContain(
        VERIFY_RUNS_ENV,
      );
    }
    const base = synth(false);
    expect(
      () =>
        new DashboardStack(appWithoutBundling(), "MultiTenantVerify", {
          vpc: base.network.vpc,
          apiSubnets: { subnetGroupName: "app" },
          apiSecurityGroup: base.network.controlSecurityGroup,
          databaseSecret: base.data.databaseSecret,
          databaseName: "lgtmoose",
          artifactBucket: base.data.artifactBucket,
          allowedOrgs: [],
          multiTenant: true,
          verifyRepos: ["acme/web"],
          logRetention: RetentionDays.ONE_WEEK,
        }),
    ).toThrow(/verifyRepos isn't for a multi-tenant deployment/);
  }, 60_000);

  it("says what the role may do with people's tokens, every action of it, in every place (NIC-1231)", async () => {
    const granted = new Set(
      Object.values(template.findResources("AWS::IAM::Policy"))
        .filter((policy) =>
          JSON.stringify(policy.Properties?.Roles ?? []).includes("DashboardApiFunction"),
        )
        .flatMap(
          (policy) =>
            (policy.Properties?.PolicyDocument?.Statement ?? []) as {
              Effect: string;
              Action: string | string[];
              Resource: unknown;
            }[],
        )
        .filter(
          (statement) =>
            statement.Effect === "Allow" &&
            JSON.stringify(statement.Resource).includes(`${PERSON_SECRET_PREFIX}*`),
        )
        .flatMap((statement) => [statement.Action].flat()),
    );
    // How each granted action is put in words.
    const words: Record<string, RegExp> = {
      "secretsmanager:CreateSecret": /\bcreate\b/,
      "secretsmanager:UpdateSecret": /\bupdate\b/,
      "secretsmanager:TagResource": /\btag\b/,
      "secretsmanager:UntagResource": /\buntag\b/,
      "secretsmanager:DescribeSecret": /\bdescribe\b/,
      "secretsmanager:ListSecretVersionIds": /ListSecretVersionIds|version dates/,
      "secretsmanager:DeleteSecret": /\bdelete\b/,
      "secretsmanager:RestoreSecret": /\brestore\b/,
      "secretsmanager:UpdateSecretVersionStage": /UpdateSecretVersionStage/,
    };
    expect([...granted].sort()).toEqual(Object.keys(words).sort());
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const security = await readFile(join(root, "SECURITY.md"), "utf8");
    const row = (n: number) =>
      security.split("\n").find((line) => line.startsWith(`| ${n} `)) ?? "";
    const places = {
      "SECURITY.md row 17": row(17),
      "SECURITY.md row 21": row(21),
      "docs/dashboard.md": await readFile(join(root, "docs/dashboard.md"), "utf8"),
      "docs/security.md": await readFile(join(root, "docs/security.md"), "utf8"),
    };
    for (const [place, text] of Object.entries(places)) {
      // The sentence that says what the dashboard may do with the person secrets.
      const about = text
        .split(/(?<=\.)\s+/)
        .filter((sentence) => sentence.includes("lgtmoose/person/*") && / may /.test(sentence))
        .join(" ");
      expect(about, `${place} doesn't say what the role may do`).not.toBe("");
      for (const [action, word] of Object.entries(words)) {
        expect(word.test(about), `${place} doesn't say ${action}`).toBe(true);
      }
    }
  });

  it("needs only @lgtmoose/config for the person constants, not the credential runtime", async () => {
    const pkg = JSON.parse(
      await readFile(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain(
      "@lgtmoose/person-credentials",
    );
  });

  it("publishes the dashboard's origin for its API, and the URLs operators need", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", { Name: ORIGIN_PARAMETER_NAME });
    template.hasOutput(STACK_OUTPUTS.dashboard.dashboardUrl, Match.anyValue());
    template.hasOutput(STACK_OUTPUTS.dashboard.oauthCallbackUrl, {
      Value: Match.objectLike({
        "Fn::Join": ["", Match.arrayWith([Match.stringLikeRegexp("/api/auth/callback$")])],
      }),
    });
  });

  it("wires custom domainNames, ACM certificate, prebuilt site/handler overrides, and empty allowedOrgs in multiTenant mode", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "lgtmoose-prebuilt-site-"));
    try {
      await writeFile(join(siteDir, "index.html"), "<!doctype html><html></html>");
      const certArn =
        "arn:aws:acm:us-east-1:123456789012:certificate/11111111-1111-1111-1111-111111111111";
      const customApp = appWithoutBundling();
      const certificate = Certificate.fromCertificateArn(
        new Stack(customApp, "CertHolder"),
        "Cert",
        certArn,
      );
      const customBuilt = buildApp(
        parseDeployConfig({
          profile: "cloud",
          providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
        }),
        customApp,
        {
          dashboardDomain: { domainNames: ["app.lgtmoose.dev"], certificate },
          assets: {
            dashboardHandler: {
              code: Code.fromInline("export const handler = async () => ({ statusCode: 200 });"),
              handler: "index.handler",
            },
            dashboardSiteDir: siteDir,
          },
        },
      );
      const customTemplate = Template.fromStack(customBuilt.dashboard!);
      customTemplate.hasResourceProperties("AWS::Lambda::Function", {
        Environment: {
          Variables: Match.objectLike({
            ALLOWED_ORGS: "",
            MULTI_TENANT: "true",
            LGTMOOSE_AWS_ACCOUNT_ID: Match.anyValue(),
            ARTIFACT_KMS_KEY_ID: Match.anyValue(),
            JOB_QUEUE_URL: Match.anyValue(),
          }),
        },
      });
      const customPolicies = JSON.stringify(customTemplate.findResources("AWS::IAM::Policy"));
      expect(customPolicies).toContain("tenants/*/exports/*");
      expect(customPolicies).toContain("s3:PutObject*");
      expect(customPolicies).toContain("kms:Encrypt");
      expect(customPolicies).toContain("kms:GenerateDataKey*");
      expect(customPolicies).toContain("lgtmoose/tenant/*");
      expect(customPolicies).toContain("lgtmoose/cloud/tenants/*/tickets/*");
      expect(customPolicies).toContain("sts:AssumeRole");
      expect(customPolicies).toContain("sts:ExternalId");
      expect(customPolicies).toContain("sqs:SendMessage");
      expect(apiRolePolicies()).not.toContain("lgtmoose/tenant/*");
      expect(apiRolePolicies()).not.toContain("lgtmoose/cloud/tenants/*/tickets/*");
      expect(apiRolePolicies()).not.toContain("sts:AssumeRole");
      expect(apiRolePolicies()).not.toContain("kms:Encrypt");
      for (const tpl of [template, customTemplate]) {
        tpl.hasResourceProperties("AWS::CloudFront::Function", {
          FunctionConfig: { Runtime: "cloudfront-js-2.0" },
        });
        // The same pages that sign-in may return to (NIC-2716) and docker compose serves.
        const [rewrite] = Object.values(tpl.findResources("AWS::CloudFront::Function"));
        const code = String(rewrite?.Properties.FunctionCode);
        expect([...code.matchAll(/"(\/[a-z-]+)": true/g)].map(([, page]) => page)).toEqual([
          ...DASHBOARD_PAGES,
        ]);
      }
      customTemplate.hasResourceProperties("AWS::CloudFront::Distribution", {
        DistributionConfig: Match.objectLike({
          Aliases: ["app.lgtmoose.dev"],
          ViewerCertificate: Match.objectLike({ AcmCertificateArn: certArn }),
        }),
      });
      customTemplate.hasResourceProperties("AWS::SSM::Parameter", {
        Name: ORIGIN_PARAMETER_NAME,
        Value: "https://app.lgtmoose.dev",
      });
      customTemplate.hasOutput(STACK_OUTPUTS.dashboard.dashboardUrl, {
        Value: "https://app.lgtmoose.dev",
      });
      customTemplate.hasOutput(STACK_OUTPUTS.dashboard.oauthCallbackUrl, {
        Value: "https://app.lgtmoose.dev/api/auth/callback",
      });

      const base = synth(false);
      expect(
        () =>
          new DashboardStack(appWithoutBundling(), "MissingCert", {
            vpc: base.network.vpc,
            apiSubnets: { subnetGroupName: "app" },
            apiSecurityGroup: base.network.controlSecurityGroup,
            databaseSecret: base.data.databaseSecret,
            databaseName: "lgtmoose",
            artifactBucket: base.data.artifactBucket,
            allowedOrgs: ["lgtmoose"],
            logRetention: RetentionDays.ONE_WEEK,
            domainNames: ["app.lgtmoose.dev"],
          }),
      ).toThrow(/ACM certificate/);

      expect(
        () =>
          new DashboardStack(appWithoutBundling(), "MissingDomain", {
            vpc: base.network.vpc,
            apiSubnets: { subnetGroupName: "app" },
            apiSecurityGroup: base.network.controlSecurityGroup,
            databaseSecret: base.data.databaseSecret,
            databaseName: "lgtmoose",
            artifactBucket: base.data.artifactBucket,
            allowedOrgs: ["lgtmoose"],
            logRetention: RetentionDays.ONE_WEEK,
            certificate,
          }),
      ).toThrow(/at least one domainName/);
    } finally {
      await rm(siteDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("auto-enables crossRegionReferences on DashboardStack so us-east-2 consumes a us-east-1 ACM cert cleanly (NIC-1545)", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "lgtmoose-xregion-site-"));
    try {
      await writeFile(join(siteDir, "index.html"), "<!doctype html><html></html>");
      const app = appWithoutBundling();
      const edgeEnv = { account: "111111111111", region: "us-east-1" };
      const cloudEnv = { account: "111111111111", region: "us-east-2" };
      const edgeStack = new Stack(app, "CloudEdgeCert", {
        env: edgeEnv,
        crossRegionReferences: true,
      });
      const certificate = new Certificate(edgeStack, "DashboardCert", {
        domainName: "app.lgtmoose.dev",
        validation: CertificateValidation.fromDns(),
      });
      const stacks = buildApp(
        parseDeployConfig({
          profile: "cloud",
          region: "us-east-1",
          providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
        }),
        app,
        {
          env: cloudEnv,
          dashboardDomain: { domainNames: ["app.lgtmoose.dev"], certificate },
          assets: {
            dashboardHandler: {
              code: Code.fromInline("export const handler = async () => ({ statusCode: 200 });"),
              handler: "index.handler",
            },
            dashboardSiteDir: siteDir,
          },
        },
      );
      expect(stacks.dashboard).toBeDefined();
      expect(stacks.dashboard!.account).toBe("111111111111");
      expect(stacks.dashboard!.region).toBe("us-east-2");
      expect(stacks.network.region).toBe("us-east-2");

      const assembly = app.synth();
      const dashTemplate = assembly.getStackByName(stacks.dashboard!.stackName).template as {
        Resources?: Record<string, { Type?: string }>;
      };
      expect(
        Object.values(dashTemplate.Resources ?? {}).some(
          (resource) => resource.Type === "Custom::CrossRegionExportReader",
        ),
      ).toBe(true);

      const edgeTemplate = assembly.getStackByName(edgeStack.stackName).template as {
        Resources?: Record<string, { Type?: string }>;
      };
      expect(
        Object.values(edgeTemplate.Resources ?? {}).some(
          (resource) => resource.Type === "Custom::CrossRegionExportWriter",
        ),
      ).toBe(true);

      Template.fromStack(stacks.dashboard!).hasResourceProperties("AWS::CloudFront::Distribution", {
        DistributionConfig: Match.objectLike({
          Aliases: ["app.lgtmoose.dev"],
        }),
      });
    } finally {
      await rm(siteDir, { recursive: true, force: true });
    }
  }, 60_000);
});
