import { Template } from "aws-cdk-lib/assertions";
import { parseDeployConfig, type DeployConfigInput } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { HANDOFF_PREFIX, PERSON_SECRET_PREFIX } from "./review-workflow.js";
import { appWithoutBundling } from "./test-utils.js";

/** PR authors' own Claude tokens in the CDK app (NIC-1230). */

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;
type Statement = { Effect: string; Action: string | string[]; Resource: unknown };
interface State {
  Type: string;
  Next?: string;
  End?: boolean;
  Default?: string;
  Choices?: Record<string, unknown>[];
  Parameters?: Record<string, unknown>;
  Retry?: { ErrorEquals: string[]; MaxAttempts?: number }[];
  Catch?: { ErrorEquals: string[]; Next: string }[];
  ResultSelector?: Record<string, unknown>;
  Branches?: { StartAt: string; States: Record<string, State> }[];
  ItemSelector?: Record<string, unknown>;
  ItemProcessor?: { States: Record<string, State> };
}

function synth(extra: Partial<DeployConfigInput> = {}) {
  const config = parseDeployConfig({
    allowedOrgs: ["lgtmoose"],
    providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    ...extra,
  });
  const stacks = buildApp(config, appWithoutBundling());
  const template = Template.fromStack(stacks.workflow);
  const resources = template.toJSON().Resources as Resources;
  const [machine] = Object.values(resources).filter(
    (r) => r.Type === "AWS::StepFunctions::StateMachine",
  );
  const body = machine?.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] };
  const text = body["Fn::Join"][1].map((p) => (typeof p === "string" ? p : "REF")).join("");
  const { States } = JSON.parse(text) as { States: Record<string, State> };
  const roleStatements = (roleId: string): Statement[] =>
    Object.values(resources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .filter((r) => (r.Properties.Roles as { Ref: string }[]).some((ref) => ref.Ref === roleId))
      .flatMap((r) => (r.Properties.PolicyDocument as { Statement: Statement[] }).Statement);
  return { stacks, template, resources, States, roleStatements, proxy: stacks.proxy };
}

const actions = (list: Statement[]) =>
  list.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));

describe("personal Claude tokens on", () => {
  let s: ReturnType<typeof synth>;
  beforeAll(() => {
    s = synth({ personalCredentials: { claude: true } });
  }, 120_000);

  const personalTask = () => {
    const entry = Object.values(s.resources).find(
      (r) =>
        r.Type === "AWS::ECS::TaskDefinition" &&
        JSON.stringify(r.Properties.ContainerDefinitions).includes("LGTMOOSE_CREDENTIAL_SOURCE"),
    );
    if (entry === undefined) throw new Error("no personal task definition");
    return entry.Properties;
  };

  it("runs a person's token in a task definition of its own, claude-code, with no secret", () => {
    const [container] = personalTask().ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
      Secrets?: unknown;
    }[];
    expect(container?.Secrets).toBeUndefined();
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    expect(env).toMatchObject({
      LGTMOOSE_HARNESS: "claude-code",
      LGTMOOSE_AUTH: "oauth-token",
      LGTMOOSE_CREDENTIAL_SOURCE: "handoff",
      LGTMOOSE_MODEL: "sonnet",
      LGTMOOSE_FAST_MODEL: "haiku",
    });
    // No task definition anywhere carries a person's secret or a token variable.
    const all = JSON.stringify(
      Object.values(s.resources).filter((r) => r.Type === "AWS::ECS::TaskDefinition"),
    );
    expect(all).not.toContain(PERSON_SECRET_PREFIX);
    expect(all).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("lets only the broker read people's tokens; no task, execution or other role can", () => {
    const personSecret = (statement: Statement) =>
      JSON.stringify(statement.Resource).includes(PERSON_SECRET_PREFIX);
    const readers = Object.entries(s.resources)
      .filter(([, r]) => r.Type === "AWS::IAM::Role")
      .filter(([id]) =>
        s
          .roleStatements(id)
          .some(
            (st) =>
              st.Effect === "Allow" &&
              personSecret(st) &&
              actions([st]).includes("secretsmanager:GetSecretValue"),
          ),
      )
      .map(([id]) => id);
    expect(readers).toHaveLength(1);
    expect(readers[0]).toMatch(/BrokerFunction/);
    // And no role may read every secret.
    for (const [id, r] of Object.entries(s.resources)) {
      if (r.Type !== "AWS::IAM::Role") continue;
      for (const st of s.roleStatements(id)) {
        if (actions([st]).includes("secretsmanager:GetSecretValue")) {
          expect(JSON.stringify(st.Resource)).not.toBe('"*"');
        }
      }
    }
  });

  it("starts the person's sandbox with only the batch's URLs and the handoff key in its overrides", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const branch = items["Attempt-Person"]?.Branches?.[0]?.States ?? {};
    const review = branch["Review-Person"];
    const overrides =
      (
        review?.Parameters?.Overrides as
          { ContainerOverrides: { Environment: { Name: string }[] }[] } | undefined
      )?.ContainerOverrides ?? [];
    expect(overrides).toHaveLength(1);
    expect(overrides.flatMap((o) => o.Environment.map((e) => e.Name)).sort()).toEqual([
      "LGTMOOSE_BATCH_URLS",
      "LGTMOOSE_HANDOFF_KEY",
    ]);
    expect(JSON.stringify(review)).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    // The presign step asks for the handoff's URLs; the lease and release name the person.
    expect(branch["Presign-Person"]?.Parameters).toMatchObject({ handoff: true });
    expect(branch["Lease-Person"]?.Parameters).toMatchObject({
      action: "acquire-person",
      "userId.$": "$.person.userId",
    });
    expect(branch["Release-Person"]?.Parameters).toMatchObject({
      action: "release-person",
    });
    // A failed task gives the lease back too.
    expect(branch["Review-Person"]?.Catch?.[0]?.Next).toBe("ReleaseAfterFailure-Person");
  });

  it("tries the author's token first, and falls back to the provider chain", () => {
    const { States } = s;
    expect(States.Batches?.ItemSelector).toMatchObject({ "person.$": "$.prepared.person" });
    // A run that names nobody (a bot, a fork, no ID) gets {} and goes straight to the chain.
    expect(States["Superseded?"]?.Default).toBe("PersonNamed?");
    expect(States.NoPerson?.Next).toBe("Batches");
    const items = States.Batches?.ItemProcessor?.States ?? {};
    expect(items["Personal?"]).toMatchObject({
      Choices: [{ Variable: "$.person.userId", IsPresent: true, Next: "Attempt-Person" }],
      Default: "Attempt",
    });
    // A limit, a refusal or no usable output: the provider chain (Bedrock here).
    expect(items["Attempt-Person"]?.Next).toBe("FallBack-Person?");
    expect(items["FallBack-Person?"]).toMatchObject({
      Choices: [{ Variable: "$.personal.fallback", BooleanEquals: true, Next: "Attempt" }],
      Default: "BatchDone-Person",
    });
    // No token stored: straight on.
    const branch = items["Attempt-Person"]?.Branches?.[0]?.States ?? {};
    expect(branch["Token-Person?"]).toMatchObject({ Default: "NoToken-Person" });
    // A slot that never came free is recorded, then the chain; any other failure, the chain.
    expect(items["Attempt-Person"]?.Catch?.map((c) => [c.ErrorEquals, c.Next])).toEqual([
      [["Lgtmoose.CredentialBusy"], "Busy-Person"],
      [["States.ALL"], "Attempt"],
    ]);
    expect(items["Busy-Person"]?.Next).toBe("Attempt");
  });

  it("lets the presigner sign only a GET and a DELETE for handoffs, and denies them to the control task", () => {
    const allowsOnHandoffs = Object.entries(s.resources)
      .filter(([, r]) => r.Type === "AWS::IAM::Role")
      .flatMap(([id]) =>
        s
          .roleStatements(id)
          .filter(
            (st) => st.Effect === "Allow" && JSON.stringify(st.Resource).includes(HANDOFF_PREFIX),
          )
          .map((st) => [id, actions([st]).sort()] as const),
      );
    const byRole = new Map(
      allowsOnHandoffs.map(([id, granted]) => [id.replace(/[0-9A-F]{8}$/, ""), granted]),
    );
    const roles = [...byRole.keys()];
    expect(roles.some((id) => id.includes("PresignerRole"))).toBe(true);
    expect(roles.some((id) => id.includes("BrokerFunction"))).toBe(true);
    expect(roles).toHaveLength(2);
    const presigner = roles.find((id) => id.includes("PresignerRole"))!;
    expect(byRole.get(presigner)).toEqual(["s3:DeleteObject", "s3:GetObject"]);
    const control = Object.keys(s.resources).find(
      (id) => id.startsWith("ControlTaskTaskRole") && s.resources[id]?.Type === "AWS::IAM::Role",
    )!;
    expect(
      s
        .roleStatements(control)
        .some((st) => st.Effect === "Deny" && JSON.stringify(st.Resource).includes(HANDOFF_PREFIX)),
    ).toBe(true);
  });

  it("names eligible authors in the control task, gives the broker one slot per person, and reaches Claude's API", () => {
    expect(JSON.stringify(s.resources)).toContain("LGTMOOSE_PERSONAL_CLAUDE");
    const broker = Object.values(s.resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Environment ?? {}).includes("LGTMOOSE_LEASE_TTL_SECONDS"),
    );
    const env = broker?.Properties.Environment as
      { Variables: Record<string, unknown> } | undefined;
    expect(env?.Variables).toMatchObject({
      LGTMOOSE_PERSONAL_LIMIT: "1",
      LGTMOOSE_CREDENTIALS: "{}",
    });
    expect(JSON.stringify(Template.fromStack(s.proxy).toJSON())).toContain("api.anthropic.com");
  });
});

describe("personal Claude tokens off (the default)", () => {
  it("adds nothing: no task definition, no broker, no person states, no Claude API", () => {
    const s = synth();
    const text = JSON.stringify(s.resources);
    expect(text).not.toContain("LGTMOOSE_CREDENTIAL_SOURCE");
    expect(text).not.toContain("LGTMOOSE_PERSONAL");
    expect(text).not.toContain(PERSON_SECRET_PREFIX);
    expect(text).not.toContain("Attempt-Person");
    expect(s.States.Batches?.ItemSelector).not.toHaveProperty("person.$");
    expect(JSON.stringify(Template.fromStack(s.proxy).toJSON())).not.toContain("api.anthropic.com");
  });
});
