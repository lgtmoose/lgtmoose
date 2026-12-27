import { isDeepStrictEqual } from "node:util";
import { Template } from "aws-cdk-lib/assertions";
import { SECRET_NAMES, isGitHubHost, parseDeployConfig } from "@lgtmoose/config";
import { RECONCILER_OBJECTS, headKeys, runKeys } from "@lgtmoose/pipeline";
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
let dashboard: Resources;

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
  dashboard = Template.fromStack(stacks.dashboard!).toJSON().Resources as Resources;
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

/** Whether statements allow `action` on `key` of the artifact bucket (a prefix, for a listing). */
function allowsObject(
  statements: (Statement & { Condition?: unknown })[],
  action: string,
  key: string,
): boolean {
  const like = (pattern: string, value: string) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(
      value,
    );
  // An ARN's text after the bucket's own, which is a reference: "/runs/*", or "" for the bucket.
  const path = (arn: unknown) => {
    const parts = (arn as { "Fn::Join"?: [string, unknown[]] })["Fn::Join"]?.[1] ?? [arn];
    return parts.filter((part) => typeof part === "string").join("");
  };
  return statements.some((statement) => {
    if (statement.Effect !== "Allow") return false;
    if (!actionsOf(statement).some((granted) => like(granted, action))) return false;
    const paths = [statement.Resource].flat().map(path);
    if (action !== "s3:ListBucket") {
      return statement.Condition === undefined && paths.some((p) => like(p, `/${key}`));
    }
    if (!paths.includes("")) return false;
    const condition = statement.Condition as
      { StringLike?: { "s3:prefix"?: string[] } } | undefined;
    if (condition === undefined) return true;
    return [condition.StringLike?.["s3:prefix"] ?? []].flat().some((p) => like(p, key));
  });
}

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
  let mtApi: Resources;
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
    mtApi = Template.fromStack(stacks.api).toJSON().Resources as Resources;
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

    // No role across Workflow or Dashboard gets an unconditioned KMS key-usage grant on ArtifactKey;
    // DSAR grant-revocation actions (kms:ListGrants, kms:RevokeGrant) are allowed strictly on ReconcileFunction.
    const dsarGrantActions = new Set(["kms:ListGrants", "kms:RevokeGrant"]);
    for (const [stackName, resources] of [
      ["workflow", mtWorkflow],
      ["dashboard", mtDashboard],
    ] as const) {
      const policies = ofType(resources, "AWS::IAM::Policy");
      const kmsGrants = policies
        .flatMap(
          (p) =>
            (p.Properties.PolicyDocument as { Statement: (Statement & { Condition?: unknown })[] })
              .Statement,
        )
        .filter(
          (s) =>
            actionsOf(s).some((a) => a.startsWith("kms:") && !dsarGrantActions.has(a)) &&
            JSON.stringify(s.Resource).includes("ArtifactKey"),
        );
      expect(kmsGrants.length, stackName).toBeGreaterThan(0);
      for (const s of kmsGrants) {
        expect(JSON.stringify(s.Condition), stackName).toContain("kms:EncryptionContext:tenant_id");
      }
      const grantMgmtPolicies = policies.filter((p) =>
        (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement.some(
          (s) =>
            actionsOf(s).some((a) => dsarGrantActions.has(a)) &&
            JSON.stringify(s.Resource).includes("ArtifactKey"),
        ),
      );
      if (stackName === "dashboard") {
        expect(grantMgmtPolicies).toHaveLength(0);
      } else {
        expect(
          grantMgmtPolicies.every((p) =>
            JSON.stringify(p.Properties.Roles ?? []).includes("ReconcileFunctionServiceRole"),
          ),
        ).toBe(true);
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

  it("wires multi-tenant BrokerFunction into control VPC with DB/BYO least-privilege and keeps sandboxes isolated", () => {
    const brokerEntry = Object.entries(mtWorkflow).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("ReviewBrokerFunction"),
    );
    expect(brokerEntry).toBeDefined();
    const brokerFn = brokerEntry![1];
    const vpcConfig = brokerFn.Properties.VpcConfig as
      { SecurityGroupIds?: unknown[]; SubnetIds?: unknown[] } | undefined;
    expect(vpcConfig?.SubnetIds?.length).toBeGreaterThan(0);
    expect(JSON.stringify(vpcConfig?.SecurityGroupIds)).toContain("ControlSg");
    expect(JSON.stringify(vpcConfig?.SecurityGroupIds)).not.toContain("SandboxSg");

    const brokerEnv = (brokerFn.Properties.Environment as { Variables?: Record<string, unknown> })
      ?.Variables;
    expect(brokerEnv).toMatchObject({
      MULTI_TENANT: "true",
      DATABASE_NAME: "lgtmoose",
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    });
    expect(brokerEnv?.DATABASE_SECRET_ARN).toBeDefined();

    const brokerRole = findRoleId(mtWorkflow, "ReviewBrokerFunctionServiceRole");
    const brokerStatements = grantsIn(mtWorkflow, brokerRole);
    const secretReads = brokerStatements.filter((s) =>
      actionsOf(s).some((a) => a.startsWith("secretsmanager:")),
    );
    expect(secretReads.length).toBeGreaterThan(0);
    for (const s of secretReads) {
      const res = JSON.stringify(s.Resource);
      expect(res).not.toBe('"*"');
      expect(res).not.toContain(SECRET_NAMES.githubApp);
      expect(res).not.toContain(SECRET_NAMES.githubWebhook);
      expect(res).not.toContain(SECRET_NAMES.linearTickets);
      expect(
        res.includes("DatabaseSecret") ||
          res.includes("lgtmoose/provider/") ||
          res.includes("lgtmoose/person/") ||
          res.includes("lgtmoose/tenant/*"),
      ).toBe(true);
    }

    const assumeRole = brokerStatements.filter((s) => actionsOf(s).includes("sts:AssumeRole"));
    expect(assumeRole).toHaveLength(1);
    expect(actionsOf(assumeRole[0]!)).toEqual(["sts:AssumeRole"]);
    expect(assumeRole[0]).toMatchObject({
      Effect: "Allow",
      Condition: { StringLike: { "sts:ExternalId": "lgtmoose-*" } },
    });

    // Sandboxes in multi-tenant mode never receive DB secrets, tenant BYO secrets, or sts:AssumeRole.
    const mtSandboxes = ofType(mtWorkflow, "AWS::ECS::TaskDefinition").filter((def) => {
      const [container] = def.Properties.ContainerDefinitions as { Name: string }[];
      return container?.Name !== "control";
    });
    for (const def of mtSandboxes) {
      for (const arn of [def.Properties.TaskRoleArn, def.Properties.ExecutionRoleArn]) {
        const id = roleId(arn);
        const stmts = grantsIn(mtWorkflow, id);
        expect(JSON.stringify(stmts)).not.toContain("lgtmoose/tenant/");
        expect(JSON.stringify(stmts)).not.toContain("DatabaseSecret");
        expect(
          actionsOf({ Action: stmts.flatMap((s) => actionsOf(s)), Resource: "" }),
        ).not.toContain("sts:AssumeRole");
      }
    }
  });

  it("isolates ByoHandoffKey so only BrokerFunction encrypts and only each sandbox task role decrypts its own provider (NIC-1554 Part B)", () => {
    const byoPolicies = ofType(mtWorkflow, "AWS::IAM::Policy").filter((p) =>
      JSON.stringify(p.Properties.PolicyDocument).includes("ByoHandoffKey"),
    );
    expect(byoPolicies.length).toBeGreaterThanOrEqual(2);

    const brokerRole = findRoleId(mtWorkflow, "ReviewBrokerFunctionServiceRole");
    const brokerByoGrants = grantsIn(mtWorkflow, brokerRole).filter((s) =>
      JSON.stringify(s.Resource).includes("ByoHandoffKey"),
    );
    expect(brokerByoGrants).toHaveLength(1);
    expect(actionsOf(brokerByoGrants[0]!)).toEqual(["kms:Encrypt", "kms:GenerateDataKey*"]);
    expect(brokerByoGrants[0]).toMatchObject({
      Condition: {
        "ForAllValues:StringEquals": {
          "kms:EncryptionContextKeys": ["run", "batch", "tenant", "provider"],
        },
        Null: {
          "kms:EncryptionContext:run": "false",
          "kms:EncryptionContext:batch": "false",
          "kms:EncryptionContext:tenant": "false",
          "kms:EncryptionContext:provider": "false",
        },
      },
    });

    // Only ReviewBrokerFunctionServiceRole and Sandbox-* TaskRoles touch ByoHandoffKey.
    const sandboxRoles = Object.entries(mtWorkflow)
      .filter(
        ([id, r]) =>
          r.Type === "AWS::IAM::Role" && id.startsWith("Sandbox") && id.includes("TaskRole"),
      )
      .map(([id]) => id);
    expect(sandboxRoles.length).toBeGreaterThan(0);

    for (const p of byoPolicies) {
      const roles = ((p.Properties.Roles ?? []) as { Ref?: string }[]).map((r) => r.Ref ?? "");
      for (const role of roles) {
        expect(role === brokerRole || sandboxRoles.includes(role)).toBe(true);
      }
    }

    for (const sandboxRole of sandboxRoles) {
      const kmsGrants = grantsIn(mtWorkflow, sandboxRole).filter((s) =>
        JSON.stringify(s.Resource).includes("ByoHandoffKey"),
      );
      expect(kmsGrants).toHaveLength(1);
      expect(actionsOf(kmsGrants[0]!)).toEqual(["kms:Decrypt"]);
      expect(kmsGrants[0]).toMatchObject({
        Condition: {
          "ForAllValues:StringEquals": {
            "kms:EncryptionContextKeys": ["run", "batch", "tenant", "provider"],
          },
          Null: {
            "kms:EncryptionContext:run": "false",
            "kms:EncryptionContext:batch": "false",
            "kms:EncryptionContext:tenant": "false",
            "kms:EncryptionContext:provider": "false",
          },
          StringEquals: {
            "kms:EncryptionContext:provider": expect.any(String),
          },
        },
      });
    }
  });

  it("scopes DashboardApiFunction BYO Secrets Manager, KMS Encrypt, and STS AssumeRole least-privilege in multiTenant mode (NIC-1564)", () => {
    const dashRole = findRoleId(mtDashboard, "DashboardApiFunctionServiceRole");
    const stmts = grantsIn(mtDashboard, dashRole);

    const byoSecretStmt = stmts.find((s) =>
      JSON.stringify(s.Resource).includes("lgtmoose/tenant/*"),
    );
    expect(byoSecretStmt).toBeDefined();
    expect(actionsOf(byoSecretStmt!).sort()).toEqual([
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:PutSecretValue",
      "secretsmanager:TagResource",
      "secretsmanager:UpdateSecret",
    ]);
    expect(JSON.stringify(stmts)).not.toContain("lgtmoose/provider/*");

    const kmsStmt = stmts.find((s) => JSON.stringify(s.Resource).includes("ArtifactKey"));
    expect(kmsStmt).toBeDefined();
    expect(actionsOf(kmsStmt!)).toContain("kms:Encrypt");
    expect(kmsStmt).toMatchObject({
      Condition: { Null: { "kms:EncryptionContext:tenant_id": "false" } },
    });

    const stsStmt = stmts.find((s) => actionsOf(s).includes("sts:AssumeRole"));
    expect(stsStmt).toBeDefined();
    expect(actionsOf(stsStmt!)).toEqual(["sts:AssumeRole"]);
    expect(stsStmt).toMatchObject({
      Condition: { StringLike: { "sts:ExternalId": "lgtmoose-*" } },
    });

    const ticketSecretStmt = stmts.find((s) =>
      JSON.stringify(s.Resource).includes("lgtmoose/cloud/tenants/*/tickets/*"),
    );
    expect(ticketSecretStmt).toBeDefined();
    expect(actionsOf(ticketSecretStmt!).sort()).toEqual([
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:PutSecretValue",
      "secretsmanager:TagResource",
      "secretsmanager:UpdateSecret",
    ]);

    const controlRole = findRoleId(mtWorkflow, "ControlTaskTaskRole");
    const controlStmts = grantsIn(mtWorkflow, controlRole);
    const controlTicketStmt = controlStmts.find((s) =>
      JSON.stringify(s.Resource).includes("lgtmoose/cloud/tenants/*/tickets/*"),
    );
    expect(controlTicketStmt).toBeDefined();
    expect(actionsOf(controlTicketStmt!)).toEqual(["secretsmanager:GetSecretValue"]);

    const reconcileRole = findRoleId(mtWorkflow, "ReconcileFunctionServiceRole");
    const reconcileStmts = grantsIn(mtWorkflow, reconcileRole);
    const tenantList = reconcileStmts.find(
      (s) =>
        actionsOf(s).includes("s3:ListBucket") &&
        JSON.stringify((s as { Condition?: unknown }).Condition ?? {}).includes("tenants/*"),
    );
    const tenantDelete = reconcileStmts.find(
      (s) =>
        actionsOf(s).includes("s3:DeleteObject*") &&
        JSON.stringify(s.Resource).includes("tenants/*"),
    );
    expect(tenantList).toBeDefined();
    expect(tenantDelete).toBeDefined();
    expect(reconcileStmts.some((s) => actionsOf(s).includes("s3:*"))).toBe(false);

    const stdReconcileRole = findRoleId(workflow, "ReconcileFunctionServiceRole");
    const stdReconcileStmts = grantsIn(workflow, stdReconcileRole);
    expect(JSON.stringify(stdReconcileStmts)).not.toContain("tenants/*");
  });

  it("lets the reconciler make every call it makes on the artifact bucket (NIC-2472)", () => {
    for (const several of [false, true]) {
      const resources = several ? mtWorkflow : workflow;
      const role = grantsIn(resources, findRoleId(resources, "ReconcileFunctionServiceRole"));
      const tenant = several ? "tenants/11111111-1111-4111-8111-111111111111/" : "";
      const calls = RECONCILER_OBJECTS.filter((call) => several || call.severalTenants !== true);
      const refused = calls.filter(
        ({ action, key }) =>
          !allowsObject(role, action, `${tenant}${key.replaceAll("*", "sample")}`),
      );
      expect(refused, several ? "several tenants" : "one tenant").toEqual([]);
      // Nor a run's manifest, which holds the pull request's details.
      const { prepared } = runKeys("11111111-2222-4333-8444-555555555555");
      expect(allowsObject(role, "s3:GetObject", `${tenant}${prepared}`)).toBe(false);
    }
  });

  // Without a listing that applies to a GetObject, S3 answers a read of a missing object with
  // AccessDenied, not NoSuchKey, and the code throws instead of taking it as missing (`listBucket`
  // in review-workflow.ts). A GetObject carries no `s3:prefix`, so `StringLike` on it never applies.
  // `StringLikeIfExists` does; the presigner and the control task's tenant role also need the
  // `tenant_id` tag, which their trust policy requires of every session.
  // The conversation function with one tenant lists for the key instead (the next test).
  const tagged = {
    StringLikeIfExists: { "s3:prefix": ["tenants/${aws:PrincipalTag/tenant_id}/*"] },
    Null: { "aws:PrincipalTag/tenant_id": "false" },
  };
  const headPlans = { StringLikeIfExists: { "s3:prefix": ["tenants/*/runs/heads/*"] } };
  it.each([
    // A batch's output or attempt record, `never-started.json` among them.
    ["one", "ReconcileFunctionServiceRole", () => workflow, undefined],
    ["several", "ReconcileFunctionServiceRole", () => mtWorkflow, undefined],
    // A run's saved progress, an earlier run's manifest, a batch's output.
    ["one", "ControlTaskTaskRole", () => workflow, undefined],
    ["several", "ControlTenantRole", () => mtWorkflow, tagged],
    // A batch's output, for whether to try the next provider.
    ["one", "ReviewPresignerRole", () => workflow, undefined],
    ["several", "ReviewPresignerRole", () => mtWorkflow, tagged],
    // A lease, a cooldown, a batch's output, a refreshed sign-in.
    ["one", "ReviewBrokerFunctionServiceRole", () => workflow, undefined],
    ["several", "ReviewBrokerFunctionServiceRole", () => mtWorkflow, undefined],
    // The feedback report, a head's verification plan.
    ["one", "DashboardApiFunctionServiceRole", () => dashboard, undefined],
    ["several", "DashboardApiFunctionServiceRole", () => mtDashboard, undefined],
    // A head's verification plan.
    ["several", "ConversationFunctionServiceRole", () => mtWorkflow, headPlans],
  ])(
    "lets a missing artifact read as missing, with %s tenant(s): %s (NIC-2476)",
    (_tenants, prefix, stack, condition) => {
      const resources = stack();
      const listings = grantsIn(resources, findRoleId(resources, prefix))
        .filter((s) => allowsObject([{ ...s, Condition: undefined }], "s3:ListBucket", ""))
        .map((s: Statement & { Condition?: unknown }) => s.Condition);
      expect(listings).toContainEqual(condition);
    },
  );

  it("lets the conversation function list for a head's plan by its key, with one tenant (NIC-2477)", () => {
    const role = grantsIn(workflow, findRoleId(workflow, "ConversationFunctionServiceRole"));
    const { verifyPlan } = headKeys("acme/shop", 7, "a".repeat(40));
    expect(allowsObject(role, "s3:ListBucket", verifyPlan)).toBe(true);
  });

  it("adds GatewayApiAvailabilityAlarm and ReviewSuccessRateSloAlarm in multiTenant mode without expanding Gateway IAM (NIC-1072)", () => {
    const apiAlarms = ofType(mtApi, "AWS::CloudWatch::Alarm");
    expect(apiAlarms.some((a) => a.Properties.MetricName === "Errors")).toBe(true);

    const wfAlarms = ofType(mtWorkflow, "AWS::CloudWatch::Alarm");
    expect(
      wfAlarms.some((a) => JSON.stringify(a.Properties.Metrics ?? []).includes("ExecutionsFailed")),
    ).toBe(true);

    const gwRole = findRoleId(mtApi, "GatewayFunctionServiceRole");
    const gwActions = new Set(grantsIn(mtApi, gwRole).flatMap((s) => actionsOf(s)));
    expect(gwActions).toEqual(
      new Set([
        "sqs:SendMessage",
        "sqs:GetQueueAttributes",
        "sqs:GetQueueUrl",
        "secretsmanager:GetSecretValue",
        "secretsmanager:DescribeSecret",
      ]),
    );
  });
});

describe("sandbox non-reuse & batch isolation (NIC-1567)", () => {
  let wfResources: Resources;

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
      verify: {
        enabled: true,
        repos: ["lgtmoose/repo"],
        hosts: ["api.staging.example.com"],
        images: [
          {
            name: "node24",
            ref: `public.ecr.aws/docker/library/node:24-slim@sha256:${"a".repeat(64)}`,
          },
        ],
      },
    });
    const stacks = buildApp(config, appWithoutBundling(), { multiTenant: true });
    wfResources = Template.fromStack(stacks.workflow).toJSON().Resources as Resources;
  }, 120_000);

  function parseDefinition(resource: Resource): Record<string, unknown> {
    const body = resource.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] };
    const text = body["Fn::Join"][1]
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (typeof rec.Ref === "string") return rec.Ref;
          if (typeof rec["Fn::ImportValue"] === "string") return rec["Fn::ImportValue"];
          if (Array.isArray(rec["Fn::GetAtt"])) return String(rec["Fn::GetAtt"][0]);
        }
        return "REF";
      })
      .join("");
    return JSON.parse(text) as Record<string, unknown>;
  }

  function collectStates(
    states: Record<string, Record<string, unknown>> | undefined,
  ): { name: string; state: Record<string, unknown> }[] {
    if (states === undefined) return [];
    const out: { name: string; state: Record<string, unknown> }[] = [];
    for (const [name, state] of Object.entries(states)) {
      out.push({ name, state });
      const processor = state.ItemProcessor as
        { States?: Record<string, Record<string, unknown>> } | undefined;
      out.push(...collectStates(processor?.States));
      const branches = state.Branches as
        { States?: Record<string, Record<string, unknown>> }[] | undefined;
      for (const branch of branches ?? []) out.push(...collectStates(branch.States));
    }
    return out;
  }

  it("runs sandboxes and verify runners only as ephemeral ecs:runTask executions with no shared volumes or ECS services", () => {
    // No persistent ECS services in WorkflowStack (sandboxes and verify runners never stay warm).
    expect(ofType(wfResources, "AWS::ECS::Service")).toEqual([]);

    const taskDefs = ofType(wfResources, "AWS::ECS::TaskDefinition");
    const nonControlTasks = taskDefs.filter((def) => {
      const containers = def.Properties.ContainerDefinitions as { Name: string }[];
      return !containers.some((c) => c.Name === "control");
    });
    expect(nonControlTasks.length).toBeGreaterThanOrEqual(PROVIDERS.length + 2);

    for (const def of nonControlTasks) {
      // Ephemeral per-task storage and named empty volumes only (never EFS or Host bind mounts).
      const storage = def.Properties.EphemeralStorage as { SizeInGiB: number } | undefined;
      expect(storage?.SizeInGiB).toBeGreaterThanOrEqual(30);
      const volumes = (def.Properties.Volumes as Record<string, unknown>[] | undefined) ?? [];
      for (const vol of volumes) {
        expect(Object.keys(vol)).toEqual(["Name"]);
        expect(vol).not.toHaveProperty("EFSVolumeConfiguration");
        expect(vol).not.toHaveProperty("Host");
      }

      const containers = def.Properties.ContainerDefinitions as {
        Name: string;
        ReadonlyRootFilesystem?: boolean;
        LinuxParameters?: { Capabilities?: { Drop?: string[]; Add?: string[] } };
        Environment?: { Name: string; Value: unknown }[];
        Secrets?: { Name: string; ValueFrom: unknown }[];
      }[];
      for (const container of containers) {
        expect(container.ReadonlyRootFilesystem).toBe(true);
        expect(container.LinuxParameters?.Capabilities?.Add).toBeUndefined();
        expect(container.LinuxParameters?.Capabilities?.Drop?.length ?? 0).toBeGreaterThan(0);

        const names = [
          ...(container.Environment ?? []).map((e) => e.Name),
          ...(container.Secrets ?? []).map((s) => s.Name),
        ];
        expect(names.filter((n) => /GITHUB|GH_|DATABASE|POSTGRES|WEBHOOK/.test(n))).toEqual([]);
        expect(names).not.toContain("LGTMOOSE_TENANT_ROLE_ARN");
        expect(names).not.toContain("ARTIFACT_KMS_KEY_ID");
      }
    }
  });

  interface Override {
    Name: string;
    Value?: unknown;
    "Value.$"?: string;
  }
  /** What a sandbox's overrides may hold: presigned URLs, its model, and one fixed switch. */
  const allowedOverride = (entry: Override): boolean =>
    entry["Value.$"] === "$.presigned.urls" ||
    entry["Value.$"] === "$.presigned.fetch" ||
    entry["Value.$"] === "$.presigned.executor" ||
    entry["Value.$"] === "$.presignedSetup.fetch" ||
    entry["Value.$"] === "$.presignedSetup.carrier" ||
    entry.Name === "LGTMOOSE_MODEL" ||
    // NIC-2612: this literal only, never another value or one read from the run's input.
    isDeepStrictEqual(entry, { Name: "LGTMOOSE_REQUEST_FIGURES", Value: "1" });

  it("allows the request figures' switch in a sandbox's overrides as one literal only (NIC-2612)", () => {
    const Name = "LGTMOOSE_REQUEST_FIGURES";
    expect(allowedOverride({ Name, Value: "1" })).toBe(true);
    for (const entry of [
      { Name, Value: "0" },
      { Name, Value: 1 },
      { Name },
      { Name, "Value.$": "$.requestFigures" },
      { Name, Value: "1", "Value.$": "$.requestFigures" },
      { Name: "LGTMOOSE_REQUEST_FIGURES_2", Value: "1" },
    ]) {
      expect(allowedOverride(entry), JSON.stringify(entry)).toBe(false);
    }
  });

  it("spawns fresh isolated Fargate tasks per batch/recheck/verify attempt with single-batch presigned URLs", () => {
    const machines = ofType(wfResources, "AWS::StepFunctions::StateMachine");
    expect(machines.length).toBe(2);

    const allRunStates = machines.flatMap((machine) => {
      const def = parseDefinition(machine);
      return collectStates(def.States as Record<string, Record<string, unknown>>).filter(
        ({ state }) =>
          typeof state.Resource === "string" && state.Resource.includes(":states:::ecs:runTask"),
      );
    });

    const sandboxRuns = allRunStates.filter(
      ({ state }) => !JSON.stringify(state.Parameters).includes("LGTMOOSE_COMMAND"),
    );
    expect(sandboxRuns.length).toBeGreaterThanOrEqual(PROVIDERS.length + 1);

    for (const { name, state } of sandboxRuns) {
      const params = state.Parameters as Record<string, unknown>;
      expect(params.LaunchType, name).toBe("FARGATE");
      const net = (
        params.NetworkConfiguration as {
          AwsvpcConfiguration: {
            Subnets: string[];
            SecurityGroups: string[];
            AssignPublicIp?: string;
          };
        }
      ).AwsvpcConfiguration;
      expect(net.AssignPublicIp, name).not.toBe("ENABLED");
      if (name === "StartRunner" || name === "StartSetup") {
        expect(net.AssignPublicIp).toBe("DISABLED");
      }
      expect(net.Subnets.every((s) => s.includes("sandboxSubnet"))).toBe(true);
      expect(
        net.SecurityGroups.every(
          (sg) =>
            sg.includes("SandboxSg") ||
            sg.includes("VerifyRunnerSg") ||
            // The setup task (NIC-1382): its group reaches only the verify setup proxy.
            (name === "StartSetup" && sg.includes("VerifySetupSg")),
        ),
      ).toBe(true);
      expect(JSON.stringify(net)).not.toContain("ControlSg");
      expect(JSON.stringify(net)).not.toContain("appSubnet");

      const overrides = (
        params.Overrides as {
          ContainerOverrides: {
            Name: string;
            Environment: Override[];
          }[];
        }
      ).ContainerOverrides;
      const envEntries = overrides.flatMap((o) => o.Environment);
      expect(envEntries.length).toBeGreaterThan(0);
      for (const entry of envEntries) expect(allowedOverride(entry), entry.Name).toBe(true);
    }
  });
});
