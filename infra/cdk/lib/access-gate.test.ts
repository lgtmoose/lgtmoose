import { Template } from "aws-cdk-lib/assertions";
import { PERSON_SECRET_PREFIX, parseDeployConfig } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { ORIGIN_PARAMETER_NAME } from "./dashboard-stack.js";
import { appWithoutBundling } from "./test-utils.js";

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;
type Statement = { Effect: string; Action: string | string[]; Resource: unknown };

function workflowResources(input: object): Resources {
  const config = parseDeployConfig({ allowedOrgs: ["lgtmoose"], ...input });
  const stacks = buildApp(config, appWithoutBundling());
  return Template.fromStack(stacks.workflow).toJSON().Resources as Resources;
}

function roleRef(value: unknown): string {
  const att = (value as { "Fn::GetAtt"?: [string, string] })["Fn::GetAtt"];
  if (att === undefined) throw new Error(`not a GetAtt: ${JSON.stringify(value)}`);
  return att[0];
}

/** The control task's role and its environment. */
function control(resources: Resources): { role: string; env: Record<string, unknown> } {
  const task = Object.values(resources).find(
    (r) =>
      r.Type === "AWS::ECS::TaskDefinition" &&
      (r.Properties.ContainerDefinitions as { Name: string }[])[0]?.Name === "control",
  );
  if (task === undefined) throw new Error("no control task");
  const [container] = task.Properties.ContainerDefinitions as {
    Environment: { Name: string; Value: unknown }[];
  }[];
  return {
    role: roleRef(task.Properties.TaskRoleArn),
    env: Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value])),
  };
}

/** The reconciler Lambda's role and its environment. */
function reconciler(resources: Resources): { role: string; env: Record<string, unknown> } {
  const fn = Object.values(resources).find(
    (r) =>
      r.Type === "AWS::Lambda::Function" &&
      (r.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables
        ?.RECONCILE_LOOKBACK_HOURS !== undefined,
  );
  if (fn === undefined) throw new Error("no reconciler");
  return {
    role: roleRef(fn.Properties.Role),
    env: (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables,
  };
}

function statements(resources: Resources, roleId: string): Statement[] {
  return Object.values(resources)
    .filter((r) => r.Type === "AWS::IAM::Policy")
    .filter((r) => (r.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === roleId))
    .flatMap((r) => (r.Properties.PolicyDocument as { Statement: Statement[] }).Statement);
}

const actionsOf = (statement: Statement) =>
  Array.isArray(statement.Action) ? statement.Action : [statement.Action];
const onPersonSecrets = (statement: Statement) =>
  JSON.stringify(statement.Resource).includes(`${PERSON_SECRET_PREFIX}*`);

describe("the access gate's infrastructure", () => {
  let personal: Resources;
  let plain: Resources;
  let legacy: Resources;

  beforeAll(() => {
    personal = workflowResources({
      providers: [
        {
          id: "claude",
          harness: "claude-code",
          credentials: "personal",
          auth: ["oauth-token", "api-key"],
        },
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
      ],
      access: { whenMissing: "notify" },
    });
    plain = workflowResources({
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    });
    legacy = workflowResources({
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
      personalCredentials: { claude: true },
    });
  }, 120_000);

  it("lets the control task and the reconciler describe people's secrets and never read them", () => {
    for (const { role } of [control(personal), reconciler(personal)]) {
      const mine = statements(personal, role).filter(onPersonSecrets);
      expect(mine).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ Effect: "Allow", Action: "secretsmanager:DescribeSecret" }),
          expect.objectContaining({ Effect: "Deny", Action: "secretsmanager:GetSecretValue" }),
        ]),
      );
      const allowed = mine.filter((s) => s.Effect === "Allow").flatMap(actionsOf);
      expect(allowed).toEqual(["secretsmanager:DescribeSecret"]);
      // Nothing else in the role reads a person's secret either: no wildcard secret grant.
      const reads = statements(personal, role)
        .filter(
          (s) => s.Effect === "Allow" && actionsOf(s).includes("secretsmanager:GetSecretValue"),
        )
        .map((s) => JSON.stringify(s.Resource));
      for (const resource of reads) expect(resource).not.toContain("lgtmoose/person");
    }
  });

  it("gives them the providers and the access block, and the control task the dashboard's origin", () => {
    const access = JSON.parse(String(control(personal).env.LGTMOOSE_PERSONAL_PROVIDERS)) as {
      providers: { id: string; credentials: string }[];
      access: object;
    };
    expect(access.providers.map((p) => [p.id, p.credentials])).toEqual([
      ["claude", "personal"],
      ["bedrock", "shared"],
    ]);
    expect(access.access).toEqual({
      whenMissing: "notify",
      whenLimited: "next-personal",
      bots: "skip",
    });
    expect(reconciler(personal).env.LGTMOOSE_PERSONAL_PROVIDERS).toBe(
      control(personal).env.LGTMOOSE_PERSONAL_PROVIDERS,
    );
    expect(control(personal).env.LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER).toBe(ORIGIN_PARAMETER_NAME);
    const ssm = statements(personal, control(personal).role).filter((s) =>
      actionsOf(s).includes("ssm:GetParameter"),
    );
    expect(ssm).toHaveLength(1);
    expect(JSON.stringify(ssm[0]?.Resource)).toContain(ORIGIN_PARAMETER_NAME);
  });

  it("adds none of it without a personal provider", () => {
    for (const { role, env } of [control(plain), reconciler(plain)]) {
      expect(statements(plain, role).filter(onPersonSecrets)).toEqual([]);
      expect(env.LGTMOOSE_PERSONAL_PROVIDERS).toBeUndefined();
    }
  });

  it("doesn't let the deprecated personalCredentials describe people's secrets: it has no gate", () => {
    for (const { role } of [control(legacy), reconciler(legacy)]) {
      const described = statements(legacy, role)
        .filter(onPersonSecrets)
        .filter((s) => actionsOf(s).includes("secretsmanager:DescribeSecret"));
      expect(described).toEqual([]);
    }
  });
});
