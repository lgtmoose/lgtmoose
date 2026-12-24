import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stack } from "aws-cdk-lib";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import { Code } from "aws-cdk-lib/aws-lambda";
import type { CloudAssembly } from "aws-cdk-lib/cx-api";
import { Match, Template } from "aws-cdk-lib/assertions";
import {
  STACK_NAMES,
  STACK_OUTPUTS,
  parseDeployConfig,
  type ProviderConfig,
} from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { LGTMOOSE_VERSION, buildApp, reviewerModel, type LgtmooseStacks } from "./app.js";
import { EXAMPLE_CONFIG } from "./load-config.js";
import { appWithoutBundling } from "./test-utils.js";

describe("buildApp", () => {
  let stacks: LgtmooseStacks;
  let assembly: CloudAssembly;

  // One full synth shared by every test; it's the slow part.
  beforeAll(() => {
    const config = parseDeployConfig({
      ...EXAMPLE_CONFIG,
      region: "eu-west-2",
      allowedOrgs: ["example-org", "second-org"],
      autoReviewBots: ["claude[bot]"],
    });
    stacks = buildApp(config, appWithoutBundling());
    assembly = stacks.app.synth();
  }, 60_000);

  it("gives the gateway and the reconciler autoReviewBots (NIC-2117)", () => {
    for (const [stack, own] of [
      [STACK_NAMES.api, "JOB_QUEUE_URL"],
      [STACK_NAMES.workflow, "RECONCILE_LOOKBACK_HOURS"],
    ] as const) {
      const { Resources } = assembly.getStackByName(stack).template as {
        Resources: Record<string, { Properties?: { Environment?: { Variables?: object } } }>;
      };
      const listed = Object.values(Resources)
        .map((resource) => resource.Properties?.Environment?.Variables ?? {})
        .filter((variables) => "AUTO_REVIEW_BOTS" in variables);
      expect(listed).toMatchObject([{ AUTO_REVIEW_BOTS: "claude[bot]", [own]: expect.anything() }]);
    }
  });

  it("uses the stack and output names the CLI drives", () => {
    // The coworker's stack only with coworker.enabled (coworker-stack.test.ts).
    expect(assembly.stacks.map((s) => s.stackName).sort()).toEqual(
      Object.values(STACK_NAMES)
        .filter((name) => name !== STACK_NAMES.coworker)
        .sort(),
    );
    const outputs = (stack: { template: unknown }) =>
      Object.keys((stack.template as { Outputs?: object }).Outputs ?? {});
    expect(outputs(assembly.getStackByName(STACK_NAMES.api))).toContain(
      STACK_OUTPUTS.api.githubWebhookUrl,
    );
    expect(outputs(assembly.getStackByName(STACK_NAMES.data))).toEqual(
      expect.arrayContaining(Object.values(STACK_OUTPUTS.data)),
    );
    // The verify runner's outputs only with verify runs on (verify-runs.test.ts).
    const {
      verifyRunTaskDefinitionArns,
      verifyRunnerSecurityGroupId,
      verifySetupTaskDefinitionArns,
      verifySetupSecurityGroupId,
      ...workflow
    } = STACK_OUTPUTS.workflow;
    const workflowOutputs = outputs(assembly.getStackByName(STACK_NAMES.workflow));
    expect(workflowOutputs).toEqual(expect.arrayContaining(Object.values(workflow)));
    expect(workflowOutputs).not.toContain(verifyRunTaskDefinitionArns);
    expect(workflowOutputs).not.toContain(verifyRunnerSecurityGroupId);
    expect(workflowOutputs).not.toContain(verifySetupTaskDefinitionArns);
    expect(workflowOutputs).not.toContain(verifySetupSecurityGroupId);
    expect(outputs(assembly.getStackByName(STACK_NAMES.proxy))).toEqual([
      STACK_OUTPUTS.proxy.proxyUrl,
    ]);
  });

  it("synthesizes every stack in the configured region", () => {
    expect(assembly.stacks.map((s) => s.stackName).sort()).toEqual([
      "Lgtmoose-Api",
      "Lgtmoose-Dashboard",
      "Lgtmoose-Data",
      "Lgtmoose-Meta",
      "Lgtmoose-Network",
      "Lgtmoose-Proxy",
      "Lgtmoose-Workflow",
    ]);
    expect(stacks.network.region).toBe("eu-west-2");
  });

  it("deploys the Api and Workflow stacks after the Data stack, so migrations run first", () => {
    expect(stacks.api.dependencies).toContain(stacks.data);
    expect(stacks.workflow.dependencies).toContain(stacks.data);
    expect(stacks.dashboard?.dependencies).toContain(stacks.data);
  });

  it("passes the config's allowed orgs to the gateway", () => {
    Template.fromStack(stacks.api).hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: Match.objectLike({ ALLOWED_ORGS: "example-org,second-org" }) },
    });
  });

  it("records the deployed version", () => {
    Template.fromStack(stacks.meta).hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/lgtmoose/version",
      Value: LGTMOOSE_VERSION,
    });
  });
});

describe("reviewerModel", () => {
  const provider = (
    id: string,
    harness: ProviderConfig["harness"],
    auth: ProviderConfig["auth"],
    models?: ProviderConfig["models"],
  ): ProviderConfig => ({
    id,
    harness,
    credentials: "shared",
    auth,
    authMethods: [auth],
    ...(models === undefined ? {} : { models }),
  });

  it("uses the provider's standard tier, else the harness's default", () => {
    expect(reviewerModel(provider("c", "claude-code", "api-key", { standard: "opus" }))).toBe(
      "opus",
    );
    expect(reviewerModel(provider("c", "claude-code", "api-key"))).toBe("sonnet");
    expect(reviewerModel(provider("x", "codex", "api-key"))).toBe("");
    expect(reviewerModel(provider("s", "agent-sdk", "bedrock"))).toBe("sonnet");
  });
});

describe("buildApp cloud profile and decoupled asset overrides (NIC-1545)", () => {
  it("enables Multi-AZ/HA, multiTenant, empty allowedOrgs, custom dashboard domain, and prebuilt overrides", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "lgtmoose-app-site-"));
    try {
      await writeFile(join(siteDir, "index.html"), "<!doctype html><html></html>");
      const config = parseDeployConfig({
        profile: "cloud",
        region: "us-east-1",
        providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
      });
      const app = appWithoutBundling();
      const certArn =
        "arn:aws:acm:us-east-1:123456789012:certificate/22222222-2222-2222-2222-222222222222";
      const certificate = Certificate.fromCertificateArn(
        new Stack(app, "CloudCert"),
        "Certificate",
        certArn,
      );
      const inlineHandler = {
        code: Code.fromInline("export const handler = async () => ({ statusCode: 200 });"),
        handler: "index.handler",
      };
      const cloudStacks = buildApp(config, app, {
        dashboardDomain: { domainNames: ["app.lgtmoose.dev"], certificate },
        assets: {
          gatewayHandler: inlineHandler,
          migrateHandler: inlineHandler,
          dispatchHandler: inlineHandler,
          conversationHandler: inlineHandler,
          reconcileHandler: inlineHandler,
          learningsSyncHandler: inlineHandler,
          presignHandler: inlineHandler,
          dashboardHandler: inlineHandler,
          dashboardSiteDir: siteDir,
        },
      });

      Template.fromStack(cloudStacks.network).resourceCountIs("AWS::EC2::NatGateway", 2);
      Template.fromStack(cloudStacks.proxy).hasResourceProperties("AWS::ECS::Service", {
        DesiredCount: 2,
      });
      const dataTemplate = Template.fromStack(cloudStacks.data);
      dataTemplate.hasResourceProperties("AWS::RDS::DBInstance", {
        DBInstanceClass: "db.t4g.small",
        MultiAZ: true,
      });
      dataTemplate.resourceCountIs("AWS::KMS::Key", 1);

      Template.fromStack(cloudStacks.api).hasResourceProperties("AWS::Lambda::Function", {
        Handler: "index.handler",
        Environment: {
          Variables: Match.objectLike({
            ALLOWED_ORGS: "",
            MULTI_TENANT: "true",
          }),
        },
      });
      Template.fromStack(cloudStacks.workflow).hasResourceProperties("AWS::IAM::Role", {
        RoleName: Match.absent(),
        AssumeRolePolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: ["sts:AssumeRole", "sts:TagSession"],
            }),
          ]),
        }),
      });
      const dashTemplate = Template.fromStack(cloudStacks.dashboard!);
      dashTemplate.hasResourceProperties("AWS::CloudFront::Distribution", {
        DistributionConfig: Match.objectLike({
          Aliases: ["app.lgtmoose.dev"],
          ViewerCertificate: Match.objectLike({ AcmCertificateArn: certArn }),
        }),
      });
      dashTemplate.hasOutput(STACK_OUTPUTS.dashboard.dashboardUrl, {
        Value: "https://app.lgtmoose.dev",
      });
    } finally {
      await rm(siteDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses consumer and personal auth in buildApp and WorkflowStack when profile is cloud, and tags BrokerFunction/CredentialHealthFunction with harness + MULTI_TENANT (NIC-1551)", () => {
    const baseCloud = parseDeployConfig({
      profile: "cloud",
      region: "us-east-1",
      providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
    });
    const stacks = buildApp(baseCloud, appWithoutBundling());
    const wf = Template.fromStack(stacks.workflow);
    wf.hasResourceProperties("AWS::Lambda::Function", {
      Description: "Leases the reviewers' model credentials around each sandbox task.",
      Environment: {
        Variables: Match.objectLike({
          MULTI_TENANT: "true",
          LGTMOOSE_CREDENTIALS: Match.stringLikeRegexp('"harness":"claude-code"'),
        }),
      },
    });
    wf.hasResourceProperties("AWS::Lambda::Function", {
      Description:
        "Checks each model provider's stored credential, without reading it, and its Bedrock models.",
      Environment: {
        Variables: Match.objectLike({
          MULTI_TENANT: "true",
          LGTMOOSE_PROFILE: "cloud",
          LGTMOOSE_CREDENTIALS: Match.stringLikeRegexp('"harness":"claude-code"'),
        }),
      },
    });

    expect(() =>
      buildApp(
        {
          ...baseCloud,
          providers: [
            {
              id: "claude",
              harness: "claude-code",
              credentials: "shared",
              auth: "oauth-token",
              authMethods: ["oauth-token"],
            },
          ],
        },
        appWithoutBundling(),
      ),
    ).toThrow(/disallowed in Cloud mode/);
    expect(() =>
      buildApp(
        {
          ...baseCloud,
          providers: [
            {
              id: "grok",
              harness: "grok-build",
              credentials: "shared",
              auth: "api-key",
              authMethods: ["api-key"],
            },
          ],
        },
        appWithoutBundling(),
      ),
    ).toThrow(/disallowed in Cloud mode/);
    expect(() =>
      buildApp(
        {
          ...baseCloud,
          personalCredentials: { claude: true, concurrency: 2 },
        },
        appWithoutBundling(),
      ),
    ).toThrow(/disallowed/);
  });

  it("supports env override, crossRegionReferences, and queueRefreshHandler override (NIC-1545)", async () => {
    const prevAccount = process.env.CDK_DEFAULT_ACCOUNT;
    process.env.CDK_DEFAULT_ACCOUNT = "999999999999";
    const siteDir = await mkdtemp(join(tmpdir(), "lgtmoose-app-xregion-site-"));
    try {
      await writeFile(join(siteDir, "index.html"), "<!doctype html><html></html>");
      const app = appWithoutBundling();
      const config = parseDeployConfig({
        profile: "cloud",
        region: "us-east-1",
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
      });
      const inlineHandler = {
        code: Code.fromInline("export const handler = async () => ({ statusCode: 200 });"),
        handler: "index.handler",
      };
      const stacks = buildApp(config, app, {
        env: { account: "111111111111", region: "us-east-2" },
        crossRegionReferences: true,
        assets: { queueRefreshHandler: inlineHandler, dashboardSiteDir: siteDir },
      });
      expect(stacks.network.account).toBe("111111111111");
      expect(stacks.network.region).toBe("us-east-2");
      expect(stacks.dashboard?.account).toBe("111111111111");
      expect(stacks.dashboard?.region).toBe("us-east-2");

      // Cross-region consumer in us-east-1 reading from us-east-2 DataStack succeeds on synth.
      const reader = new Stack(app, "CrossRegionConsumer", {
        env: { account: "111111111111", region: "us-east-1" },
        crossRegionReferences: true,
      });
      reader.exportValue(stacks.data.artifactBucket.bucketArn, { name: "BucketArnTest" });
      const assembly = app.synth();
      const consumerTemplate = assembly.getStackByName("CrossRegionConsumer").template as {
        Resources?: Record<string, { Type?: string }>;
      };
      expect(
        Object.values(consumerTemplate.Resources ?? {}).some(
          (resource) => resource.Type === "Custom::CrossRegionExportReader",
        ),
      ).toBe(true);

      const wf = Template.fromStack(stacks.workflow);
      wf.hasResourceProperties("AWS::Lambda::Function", {
        Description:
          "Drains the Cloud 4-lane priority queue and updates queued GitHub check-run ETAs every minute.",
        Handler: "index.handler",
      });

      // Omitting region in options.env falls back to config.region without reading CDK_DEFAULT_ACCOUNT.
      const accountOnly = buildApp(config, appWithoutBundling(), {
        env: { account: "222222222222" },
      });
      expect(accountOnly.network.account).toBe("222222222222");
      expect(accountOnly.network.region).toBe("us-east-1");
    } finally {
      await rm(siteDir, { recursive: true, force: true });
      if (prevAccount === undefined) delete process.env.CDK_DEFAULT_ACCOUNT;
      else process.env.CDK_DEFAULT_ACCOUNT = prevAccount;
    }
  }, 60_000);

  it("exports the public Cloud composition surface from @lgtmoose/cdk entrypoint", async () => {
    const cdk = await import("./index.js");
    expect(cdk.buildApp).toBe(buildApp);
    expect(cdk.reviewerModel).toBe(reviewerModel);
    expect(cdk.STACK_NAMES).toEqual(STACK_NAMES);
    expect(cdk.DATABASE_NAME).toBe("lgtmoose");
    expect(typeof cdk.resolveLogRetention).toBe("function");
    expect(typeof cdk.MetaStack).toBe("function");
    expect(typeof cdk.NetworkStack).toBe("function");
    expect(typeof cdk.DataStack).toBe("function");
    expect(typeof cdk.ApiStack).toBe("function");
    expect(typeof cdk.ProxyStack).toBe("function");
    expect(typeof cdk.WorkflowStack).toBe("function");
    expect(typeof cdk.DashboardStack).toBe("function");
    expect(typeof cdk.CoworkerStack).toBe("function");
  });
});
