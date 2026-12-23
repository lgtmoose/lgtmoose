import { parseDeployConfig } from "@lgtmoose/config";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { appWithoutBundling } from "./test-utils.js";

type Resources = Record<
  string,
  { Type: string; Properties: Record<string, unknown>; DependsOn?: string[] }
>;

const MODELS = {
  fast: "anthropic.claude-haiku-4-5-20251001-v1:0",
  standard: "us.anthropic.claude-sonnet-4-6",
  // A modifier: no profile, so the tier calls the model ID as before.
  deep: "us.anthropic.claude-opus-4-8[1m]",
};

let resources: Resources;

beforeAll(() => {
  const config = parseDeployConfig({
    allowedOrgs: ["acme"],
    providers: [
      { id: "bedrock", harness: "claude-code", auth: "bedrock", models: MODELS },
      { id: "claude", harness: "claude-code", auth: "api-key", models: { standard: "sonnet" } },
      {
        id: "codex-personal",
        harness: "codex",
        credentials: "personal",
        auth: ["chatgpt-login", "api-key"],
      },
    ],
  });
  const stacks = buildApp(config, appWithoutBundling());
  resources = Template.fromStack(stacks.workflow).toJSON().Resources as Resources;
}, 120_000);

const ofType = (type: string) =>
  Object.entries(resources).filter(([, resource]) => resource.Type === type);

/** The `{ Fn::GetAtt: [id, "InferenceProfileArn"] }` of the profile for `tier`. */
function profileArn(tier: string) {
  const entry = ofType("AWS::Bedrock::ApplicationInferenceProfile").find(([, resource]) =>
    (resource.Properties.Tags as { Key: string; Value: string }[]).some(
      (tag) => tag.Key === "lgtmoose:tier" && tag.Value === tier,
    ),
  );
  if (entry === undefined) throw new Error(`no profile for ${tier}`);
  return { "Fn::GetAtt": [entry[0], "InferenceProfileArn"] };
}

function sandbox(provider: string) {
  const entry = ofType("AWS::ECS::TaskDefinition").find(([, resource]) =>
    (
      resource.Properties.ContainerDefinitions as {
        Environment: { Name: string; Value: unknown }[];
      }[]
    )[0]?.Environment.some((e) => e.Name === "LGTMOOSE_PROVIDER" && e.Value === provider),
  );
  if (entry === undefined) throw new Error(`no sandbox for ${provider}`);
  const [container] = entry[1].Properties.ContainerDefinitions as {
    Environment: { Name: string; Value: unknown }[];
  }[];
  const role = (entry[1].Properties.TaskRoleArn as { "Fn::GetAtt": [string, string] })[
    "Fn::GetAtt"
  ][0];
  return {
    dependsOn: entry[1].DependsOn ?? [],
    policies: ofType("AWS::IAM::Policy")
      .filter(([, policy]) =>
        (policy.Properties.Roles as { Ref: string }[]).some((r) => r.Ref === role),
      )
      .map(([id]) => id),
    env: Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value])),
    statements: ofType("AWS::IAM::Policy")
      .filter(([, policy]) =>
        (policy.Properties.Roles as { Ref: string }[]).some((r) => r.Ref === role),
      )
      .flatMap(
        ([, policy]) =>
          (
            policy.Properties.PolicyDocument as {
              Statement: { Action: string | string[]; Resource: unknown }[];
            }
          ).Statement,
      ),
  };
}

describe("tagged Bedrock application inference profiles (NIC-1500)", () => {
  it("copies each pinned tier's system profile or foundation model, tagged by deployment and tier", () => {
    const profiles = ofType("AWS::Bedrock::ApplicationInferenceProfile").map(([, r]) => r);
    // None for the tier with a modifier, nor for the API-key provider.
    expect(profiles).toHaveLength(2);
    const byTier = (tier: string) =>
      profiles.find((r) =>
        (r.Properties.Tags as { Key: string; Value: string }[]).some((t) => t.Value === tier),
      )?.Properties;
    const join = (parts: unknown[]) => ({ "Fn::Join": ["", parts] });
    expect(byTier("standard")).toMatchObject({
      InferenceProfileName: expect.stringMatching(/^lgtmoose-bedrock-standard-[0-9a-f]{8}$/),
      ModelSource: {
        // The stack's region and account, never a literal account ID.
        CopyFrom: join([
          "arn:",
          { Ref: "AWS::Partition" },
          ":bedrock:us-east-1:",
          { Ref: "AWS::AccountId" },
          ":inference-profile/us.anthropic.claude-sonnet-4-6",
        ]),
      },
      Tags: expect.arrayContaining([
        { Key: "lgtmoose:deployment", Value: "Lgtmoose-Workflow" },
        { Key: "lgtmoose:tier", Value: "standard" },
      ]),
    });
    expect(byTier("fast")).toMatchObject({
      ModelSource: {
        CopyFrom: join([
          "arn:",
          { Ref: "AWS::Partition" },
          ":bedrock:us-east-1::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0",
        ]),
      },
    });
  });

  it("gives the sandbox each profile and steers the alias variables to them", () => {
    const { env } = sandbox("bedrock");
    // The deploy config's models stay the models the sandbox chooses by; it swaps in the ARN.
    expect(env.LGTMOOSE_MODEL).toBe(MODELS.standard);
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toEqual(profileArn("standard"));
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toEqual(profileArn("fast"));
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(MODELS.deep);
    const profiles = JSON.stringify(env.LGTMOOSE_MODEL_PROFILES);
    expect(profiles).toContain(JSON.stringify(profileArn("standard")));
    expect(profiles).toContain(JSON.stringify(profileArn("fast")));
    expect(profiles).toContain("us.anthropic.claude-sonnet-4-6");
    expect(profiles).not.toContain("opus");
    expect(sandbox("claude").env.LGTMOOSE_MODEL_PROFILES).toBeUndefined();
  });

  it("lets the sandbox invoke and describe the profiles, and keeps the grants for overrides", () => {
    const { statements } = sandbox("bedrock");
    const resourcesFor = (action: string) =>
      statements
        .filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(action))
        .flatMap((s) => (Array.isArray(s.Resource) ? s.Resource : [s.Resource]));
    for (const action of ["bedrock:InvokeModel", "bedrock:GetInferenceProfile"]) {
      expect(resourcesFor(action)).toContainEqual(profileArn("standard"));
      expect(resourcesFor(action)).toContainEqual(profileArn("fast"));
    }
    // The pinned models and system profiles stay allowed, as before: a call through a profile
    // needs them too, and so does the deep tier, which calls its model ID.
    const invoke = JSON.stringify(resourcesFor("bedrock:InvokeModelWithResponseStream"));
    expect(invoke).toContain("::foundation-model/anthropic.claude-sonnet-4-6");
    expect(invoke).toContain(":inference-profile/us.anthropic.claude-sonnet-4-6");
    expect(invoke).toContain("::foundation-model/anthropic.claude-opus-4-8");
    expect(invoke).not.toContain("anthropic.*");
  });

  // The state machines start a task by its family, so a new revision is used as soon as it exists.
  it.each(["bedrock", "codex-personal"])(
    "registers the %s sandbox's revision only after its task role's policy (NIC-1510)",
    (provider) => {
      const { dependsOn, policies } = sandbox(provider);
      expect(policies).toHaveLength(1);
      expect(dependsOn).toEqual(expect.arrayContaining(policies));
    },
  );
});
