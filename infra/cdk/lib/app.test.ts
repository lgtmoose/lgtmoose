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
    });
    stacks = buildApp(config, appWithoutBundling());
    assembly = stacks.app.synth();
  }, 60_000);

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
    const { verifyRunTaskDefinitionArns, verifyRunnerSecurityGroupId, ...workflow } =
      STACK_OUTPUTS.workflow;
    const workflowOutputs = outputs(assembly.getStackByName(STACK_NAMES.workflow));
    expect(workflowOutputs).toEqual(expect.arrayContaining(Object.values(workflow)));
    expect(workflowOutputs).not.toContain(verifyRunTaskDefinitionArns);
    expect(workflowOutputs).not.toContain(verifyRunnerSecurityGroupId);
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
});
