import { Template } from "aws-cdk-lib/assertions";
import { SECRET_NAMES, isGitHubHost, parseDeployConfig } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { appWithoutBundling } from "./test-utils.js";

/**
 * The sandbox controls in SECURITY.md, checked on the synthesised stacks with a provider of each
 * harness and auth kind at once (Grok Build's sandbox image needs its recorded checksum to synth, so
 * it's left out here): the model sandbox can't reach GitHub and can't read GitHub or database
 * secrets. The network side (no route out, only the proxy and VPC endpoints) is in
 * network-stack.test.ts, and the proxy's refusal of hosts off its list in
 * apps/egress-proxy/src/proxy.test.ts.
 */

type Resource = { Type: string; Properties: Record<string, unknown> };
type Resources = Record<string, Resource>;
type Statement = { Effect?: string; Action: string | string[]; Resource: unknown };

const PROVIDERS = [
  { id: "claude", harness: "claude-code", auth: "oauth-token" },
  { id: "claude-key", harness: "claude-code", auth: "api-key" },
  { id: "bedrock", harness: "claude-code", auth: "bedrock" },
  { id: "sdk", harness: "agent-sdk", auth: "api-key" },
  { id: "chatgpt", harness: "codex", auth: "chatgpt-login" },
  { id: "openai", harness: "codex", auth: "api-key" },
] as const;

let workflow: Resources;
let proxy: Resources;

beforeAll(() => {
  const config = parseDeployConfig({
    allowedOrgs: ["lgtmoose"],
    providers: PROVIDERS,
    extraEgressHosts: ["gateway.example.com"],
    // Ticket coverage on: its key is the control task's, never a sandbox's.
    tickets: { provider: "linear" },
  });
  const stacks = buildApp(config, appWithoutBundling());
  workflow = Template.fromStack(stacks.workflow).toJSON().Resources as Resources;
  proxy = Template.fromStack(stacks.proxy).toJSON().Resources as Resources;
}, 120_000);

const ofType = (resources: Resources, type: string) =>
  Object.values(resources).filter((resource) => resource.Type === type);

/** Each sandbox task definition, by its LGTMOOSE_PROVIDER. */
function sandboxTasks(): { provider: string; properties: Record<string, unknown> }[] {
  return ofType(workflow, "AWS::ECS::TaskDefinition").flatMap((resource) => {
    const [container] = resource.Properties.ContainerDefinitions as {
      Environment?: { Name: string; Value: unknown }[];
    }[];
    const provider = container?.Environment?.find((e) => e.Name === "LGTMOOSE_PROVIDER")?.Value;
    return typeof provider === "string" ? [{ provider, properties: resource.Properties }] : [];
  });
}

function roleId(arn: unknown): string {
  const att = (arn as { "Fn::GetAtt"?: [string, string] })["Fn::GetAtt"];
  if (att === undefined) throw new Error(`not a GetAtt: ${JSON.stringify(arn)}`);
  return att[0];
}

/** The statements of every policy attached to a role, and the role's own managed policies. */
function grants(id: string): { statements: Statement[]; managed: unknown[] } {
  const statements = ofType(workflow, "AWS::IAM::Policy")
    .filter((policy) =>
      (policy.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === id),
    )
    .flatMap(
      (policy) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement,
    );
  const role = workflow[id];
  const inline = (
    (role?.Properties.Policies ?? []) as { PolicyDocument: { Statement: Statement[] } }[]
  ).flatMap((policy) => policy.PolicyDocument.Statement);
  return {
    statements: [...statements, ...inline],
    managed: (role?.Properties.ManagedPolicyArns ?? []) as unknown[],
  };
}

const actionsOf = (statement: Statement) =>
  Array.isArray(statement.Action) ? statement.Action : [statement.Action];

describe("sandbox controls", () => {
  it("has a sandbox task for every provider", () => {
    expect(
      sandboxTasks()
        .map((task) => task.provider)
        .toSorted(),
    ).toEqual(PROVIDERS.map((provider) => provider.id).toSorted());
  });

  it("never lets the egress proxy through to GitHub, whatever the providers", () => {
    const [task] = ofType(proxy, "AWS::ECS::TaskDefinition");
    if (task === undefined) throw new Error("the Proxy stack has no task definition");
    const [container] = task.Properties.ContainerDefinitions as {
      Environment: { Name: string; Value: string }[];
    }[];
    const hosts = container?.Environment.find((e) => e.Name === "ALLOWED_HOSTS")?.Value ?? "";
    expect(hosts).toContain("api.anthropic.com");
    expect(hosts.split(",").filter((host) => isGitHubHost(host))).toEqual([]);
    // Tickets are read by the control task: the sandbox can't reach the ticket system either.
    expect(hosts.split(",")).not.toContain("api.linear.app");
  });

  it("refuses a GitHub host in extraEgressHosts at config time", () => {
    expect(() =>
      parseDeployConfig({ allowedOrgs: ["lgtmoose"], extraEgressHosts: ["api.github.com"] }),
    ).toThrow(/GitHub/);
  });

  it("gives no sandbox role GitHub, webhook, database or other providers' secrets", () => {
    for (const { provider, properties } of sandboxTasks()) {
      for (const arn of [properties.TaskRoleArn, properties.ExecutionRoleArn]) {
        const { statements, managed } = grants(roleId(arn));
        // No AWS-managed policy that could carry secret access (the execution role's ECR and
        // logs access is granted as statements).
        expect(JSON.stringify(managed)).not.toMatch(/SecretsManager|AdministratorAccess|PowerUser/);
        for (const statement of statements) {
          const secretActions = actionsOf(statement).filter(
            (action) => action.startsWith("secretsmanager:") || action === "*",
          );
          if (secretActions.length === 0) continue;
          const resource = JSON.stringify(statement.Resource);
          // Never every secret, and only this provider's own credential.
          expect(resource).not.toBe('"*"');
          expect(resource).not.toContain(SECRET_NAMES.githubApp);
          expect(resource).not.toContain(SECRET_NAMES.githubWebhook);
          expect(resource).not.toContain(SECRET_NAMES.linearTickets);
          expect(resource).not.toMatch(/DatabaseSecret|DbSecret|Database.*Secret/i);
          expect(resource).toContain(SECRET_NAMES.provider(provider));
        }
      }
    }
  });

  it("puts no GitHub credential in a sandbox task's environment or secrets", () => {
    for (const { properties } of sandboxTasks()) {
      const [container] = properties.ContainerDefinitions as {
        Environment?: { Name: string; Value: unknown }[];
        Secrets?: { Name: string; ValueFrom: unknown }[];
      }[];
      const names = [
        ...(container?.Environment ?? []).map((e) => e.Name),
        ...(container?.Secrets ?? []).map((s) => s.Name),
      ];
      expect(names.filter((name) => /GITHUB|GH_|DATABASE|WEBHOOK/.test(name))).toEqual([]);
      expect(JSON.stringify(container?.Secrets ?? [])).not.toContain(SECRET_NAMES.githubApp);
    }
  });
});

describe("multi-tenant S3, KMS, and STS session-tag isolation (NIC-1549)", () => {
  let mtData: Resources;
  let mtWorkflow: Resources;
  let mtDashboard: Resources;

  beforeAll(() => {
    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        ...PROVIDERS,
        {
          id: "codex-personal",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "api-key"],
        },
      ],
    });
    const stacks = buildApp(config, appWithoutBundling(), { multiTenant: true });
    mtData = Template.fromStack(stacks.data).toJSON().Resources as Resources;
    mtWorkflow = Template.fromStack(stacks.workflow).toJSON().Resources as Resources;
    mtDashboard = Template.fromStack(stacks.dashboard!).toJSON().Resources as Resources;
  }, 120_000);

  function grantsIn(resources: Resources, id: string): Statement[] {
    return ofType(resources, "AWS::IAM::Policy")
      .filter((policy) =>
        (policy.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === id),
      )
      .flatMap(
        (policy) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement,
      );
  }

  function findRoleId(resources: Resources, prefix: string): string {
    const match = Object.keys(resources).find(
      (id) => resources[id]?.Type === "AWS::IAM::Role" && id.startsWith(prefix),
    );
    if (match === undefined) throw new Error(`missing role ${prefix}`);
    return match;
  }

  it("enforces SSE-KMS and bucket key on artifact bucket in DataStack", () => {
    const kmsKeys = ofType(mtData, "AWS::KMS::Key");
    expect(kmsKeys).toHaveLength(1);
    expect(kmsKeys[0]?.Properties.EnableKeyRotation).toBe(true);

    const [bucket] = ofType(mtData, "AWS::S3::Bucket");
    expect(JSON.stringify(bucket?.Properties.BucketEncryption)).toContain(
      '"SSEAlgorithm":"aws:kms"',
    );
    expect(JSON.stringify(bucket?.Properties.BucketEncryption)).toContain(
      '"BucketKeyEnabled":true',
    );

    const [policy] = ofType(mtData, "AWS::S3::BucketPolicy");
    expect(policy).toBeDefined();
    const statements = (policy!.Properties.PolicyDocument as { Statement: Statement[] }).Statement;
    const requireKms = statements.find((s) =>
      JSON.stringify(s).includes("s3:x-amz-server-side-encryption"),
    );
    expect(requireKms).toMatchObject({
      Effect: "Deny",
      Action: "s3:PutObject",
      Condition: { StringNotEquals: { "s3:x-amz-server-side-encryption": "aws:kms" } },
    });
    expect(JSON.stringify(requireKms?.Resource)).toContain("tenants/*");
  });

  it("requires STS sts:TagSession with UUID-shaped tenant_id on PresignerRole and ControlTenantRole", () => {
    for (const prefix of ["ReviewPresignerRole", "ControlTenantRole"]) {
      const id = findRoleId(mtWorkflow, prefix);
      const role = mtWorkflow[id]!;
      const trustStatements = (
        role.Properties.AssumeRolePolicyDocument as { Statement: Statement[] }
      ).Statement;
      expect(trustStatements).toHaveLength(1);
      expect(trustStatements[0]).toMatchObject({
        Effect: "Allow",
        Action: ["sts:AssumeRole", "sts:TagSession"],
        Condition: {
          Null: { "aws:RequestTag/tenant_id": "false" },
          "ForAllValues:StringEquals": { "aws:TagKeys": ["tenant_id"] },
          StringLike: {
            "aws:RequestTag/tenant_id": "????????-????-????-????-????????????",
          },
        },
      });
    }

    const presignFnRole = findRoleId(mtWorkflow, "ReviewPresignFunctionServiceRole");
    const presignAssume = grantsIn(mtWorkflow, presignFnRole).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("sts:")),
    );
    expect(presignAssume).toHaveLength(1);
    expect(presignAssume[0]).toMatchObject({
      Action: ["sts:AssumeRole", "sts:TagSession"],
      Condition: {
        Null: { "aws:RequestTag/tenant_id": "false" },
        "ForAllValues:StringEquals": { "aws:TagKeys": ["tenant_id"] },
      },
    });

    const controlRole = findRoleId(mtWorkflow, "ControlTaskTaskRole");
    const controlAssume = grantsIn(mtWorkflow, controlRole).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("sts:")),
    );
    expect(controlAssume).toHaveLength(1);
    expect(controlAssume[0]).toMatchObject({
      Action: ["sts:AssumeRole", "sts:TagSession"],
      Condition: {
        Null: { "aws:RequestTag/tenant_id": "false" },
      },
    });
    // Control task role itself has no direct S3 access when multiTenant is enabled.
    expect(
      grantsIn(mtWorkflow, controlRole).filter((s) =>
        actionsOf(s).some((a) => a.startsWith("s3:")),
      ),
    ).toEqual([]);
  });

  it("scopes PresignerRole and ControlTenantRole S3 prefixes and KMS encryption context to aws:PrincipalTag/tenant_id", () => {
    for (const prefix of ["ReviewPresignerRole", "ControlTenantRole"]) {
      const id = findRoleId(mtWorkflow, prefix);
      const roleStatements = grantsIn(mtWorkflow, id);

      const s3ObjectStatements = roleStatements.filter((s) =>
        actionsOf(s).some((a) => a.startsWith("s3:") && a !== "s3:ListBucket"),
      );
      expect(s3ObjectStatements.length).toBeGreaterThan(0);
      for (const s of s3ObjectStatements) {
        const res = JSON.stringify(s.Resource);
        expect(res).toContain("tenants/${aws:PrincipalTag/tenant_id}/");
        expect(res).not.toMatch(/["']\/runs\/\*/);
        expect(JSON.stringify((s as { Condition?: unknown }).Condition)).toContain(
          '"aws:PrincipalTag/tenant_id":"false"',
        );
      }

      const listStatements = roleStatements.filter((s) => actionsOf(s).includes("s3:ListBucket"));
      expect(listStatements).toHaveLength(1);
      expect(listStatements[0]).toMatchObject({
        Condition: {
          StringLikeIfExists: { "s3:prefix": ["tenants/${aws:PrincipalTag/tenant_id}/*"] },
          Null: { "aws:PrincipalTag/tenant_id": "false" },
        },
      });
      expect(JSON.stringify(listStatements[0])).not.toContain('"StringLike"');

      const kmsStatements = roleStatements.filter((s) =>
        actionsOf(s).some((a) => a.startsWith("kms:")),
      );
      expect(kmsStatements).toHaveLength(1);
      expect(kmsStatements[0]).toMatchObject({
        Effect: "Allow",
        Condition: {
          StringEquals: {
            "kms:EncryptionContext:tenant_id": "${aws:PrincipalTag/tenant_id}",
          },
          Null: {
            "aws:PrincipalTag/tenant_id": "false",
            "kms:EncryptionContext:tenant_id": "false",
          },
        },
      });
    }

    // No role across Workflow or Dashboard gets an unconditioned KMS grant on ArtifactKey.
    for (const [stackName, resources] of [
      ["workflow", mtWorkflow],
      ["dashboard", mtDashboard],
    ] as const) {
      const kmsGrants = ofType(resources, "AWS::IAM::Policy")
        .flatMap(
          (p) =>
            (p.Properties.PolicyDocument as { Statement: (Statement & { Condition?: unknown })[] })
              .Statement,
        )
        .filter(
          (s) =>
            actionsOf(s).some((a) => a.startsWith("kms:")) &&
            JSON.stringify(s.Resource).includes("ArtifactKey"),
        );
      expect(kmsGrants.length, stackName).toBeGreaterThan(0);
      for (const s of kmsGrants) {
        expect(JSON.stringify(s.Condition), stackName).toContain("kms:EncryptionContext:tenant_id");
      }
    }

    const convRole = findRoleId(mtWorkflow, "ConversationFunctionServiceRole");
    const convList = grantsIn(mtWorkflow, convRole).filter((s) =>
      actionsOf(s).includes("s3:ListBucket"),
    );
    expect(convList).toHaveLength(1);
    expect(convList[0]).toMatchObject({
      Condition: { StringLikeIfExists: { "s3:prefix": ["tenants/*/runs/heads/*"] } },
    });
    expect(JSON.stringify(convList[0])).not.toContain('"StringLike"');
  });
});
