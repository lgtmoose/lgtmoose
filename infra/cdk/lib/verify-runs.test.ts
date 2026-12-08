import { ArnFormat, Stack } from "aws-cdk-lib";
import { PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { Template } from "aws-cdk-lib/assertions";
import {
  VERIFY_RUNS_DEPLOY_LIMITS,
  VERIFY_RUNS_ENV,
  VERIFY_RUNS_ENV_MAX_BYTES,
  parseDeployConfig,
  readVerifyRunsEnv,
  verifyRunsEnv,
  type DeployConfig,
  type DeployConfigInput,
} from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { environmentBytes } from "./lambda.js";
import { appWithoutBundling } from "./test-utils.js";

/**
 * Verify runs (NIC-1319) in the stacks. Off, the default, the conversation Lambda has no policy.
 * On, it's the only change: the Lambda learns which repositories may ask, and no role anywhere
 * can read a verify environment. The runner's own access is NIC-1321's.
 */

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;

const base = {
  allowedOrgs: ["acme"],
  providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
  // The most aliases, at the longest logins: the deployer's other variable-length value.
  commandAliases: Array.from({ length: 5 }, (_, i) => `${"a".repeat(38)}${i}`),
} satisfies DeployConfigInput;

/** The most repositories and hosts, at the most bytes the policy may take. */
const HOST = "api.staging.example.com";
const repos = Array.from(
  { length: VERIFY_RUNS_DEPLOY_LIMITS.repos },
  (_, i) => `acme/${"w".repeat(10)}-${String(i).padStart(2, "0")}`,
);
const hosts = [
  HOST,
  ...Array.from(
    { length: VERIFY_RUNS_DEPLOY_LIMITS.hosts - 1 },
    (_, i) => `h${String(i).padStart(2, "0")}.${"x".repeat(10)}.example.com`,
  ),
];

function synth(
  config: DeployConfig,
  tweak?: (stacks: ReturnType<typeof buildApp>) => void,
): Record<string, Resources> {
  const stacks = buildApp(config, appWithoutBundling());
  tweak?.(stacks);
  return Object.fromEntries(
    Object.entries(stacks).flatMap(([name, stack]) =>
      stack === undefined || name === "app"
        ? []
        : [[name, Template.fromStack(stack as Stack).toJSON().Resources as Resources]],
    ),
  );
}

let off: Record<string, Resources>;
let on: Record<string, Resources>;

beforeAll(() => {
  off = synth(parseDeployConfig(base));
  on = synth(parseDeployConfig({ ...base, verify: { enabled: true, repos, hosts } }));
}, 300_000);

function conversationEnv(stacks: Record<string, Resources>): Record<string, unknown> {
  const fn = Object.values(stacks.workflow ?? {}).find(
    (resource) =>
      resource.Type === "AWS::Lambda::Function" &&
      resource.Properties.Description === "Handles @lgtmoose commands in pull request comments.",
  );
  if (fn === undefined) throw new Error("no conversation Lambda");
  return (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
}

/** An account ID for the tests: twelve digits, as CDK writes one into an ARN. */
const ACCOUNT = "1".repeat(12);

/**
 * Where a stack's ARNs put the region and account: as text when the stack has a concrete env
 * (the region always, the account with CDK_DEFAULT_ACCOUNT), else as pseudo parameters.
 */
interface Env {
  region: string;
  /** Undefined without CDK_DEFAULT_ACCOUNT: CDK writes `AWS::AccountId` instead. */
  account?: string;
}

/** Actions that read or manage secrets, or hand a principal more power (escalation). */
const ESCALATION = new Set([
  "iam:putrolepolicy",
  "iam:attachrolepolicy",
  "iam:putuserpolicy",
  "iam:attachuserpolicy",
  "iam:putgrouppolicy",
  "iam:attachgrouppolicy",
  "iam:createpolicyversion",
  "iam:updateassumerolepolicy",
  "sts:assumerole",
]);
/**
 * Whether an action touches secrets or escalates: any `secretsmanager:` action, a listed
 * escalation, or a wildcard that could match one (`*`, `iam:*`, `*:Get*`...). `s3:Get*` can't.
 */
function sensitive(action: string): boolean {
  const lower = action.toLowerCase();
  const [service = "", name = ""] = lower.split(":");
  if (lower === "*" || /[*?]/.test(service) || service === "secretsmanager") return true;
  if (service !== "iam" && service !== "sts") return false;
  return /[*?]/.test(name) || ESCALATION.has(lower);
}

/** Resource types whose statements are scanned: every one that grants an identity anything. */
const SCANNED = new Set([
  "AWS::IAM::Policy",
  "AWS::IAM::ManagedPolicy",
  "AWS::IAM::Role",
  "AWS::IAM::User",
  "AWS::IAM::Group",
  "AWS::IAM::RolePolicy",
  "AWS::IAM::UserPolicy",
  "AWS::IAM::GroupPolicy",
  "AWS::SecretsManager::ResourcePolicy",
]);
/**
 * Types with a `Polic...` property that grant no identity anything: a bucket's or a queue's own
 * policy governs only that bucket or queue, and the rest aren't IAM policies at all.
 */
const NOT_GRANTS = new Set([
  "AWS::S3::BucketPolicy",
  "AWS::SQS::Queue",
  "AWS::SQS::QueuePolicy",
  "AWS::CloudFront::ResponseHeadersPolicy",
  "AWS::IAM::InstanceProfile",
  // A key's policy governs that key only (here, the personal handoff key).
  "AWS::KMS::Key",
]);

/** Pseudo parameters as `canonical` writes them. */
const PSEUDO: Record<string, string> = {
  "AWS::Partition": "${Partition}",
  "AWS::Region": "${Region}",
  "AWS::AccountId": "${Account}",
  "AWS::URLSuffix": "${URLSuffix}",
};

/** A logical ID or export name without CDK's hash suffix, which changes with the stack. */
const unhashed = (id: string) => id.replace(/[A-F0-9]{8,}$/, "");

/**
 * A resource or action as plain text, from only the forms CDK writes: text, `Ref`,
 * `Fn::GetAtt`, `Fn::ImportValue` and `Fn::Join`. Anything else is undefined: unrecognised.
 */
function canonical(value: unknown, env: Env): string | undefined {
  if (typeof value === "string") {
    const regional = value.replaceAll(`:${env.region}:`, ":${Region}:");
    return env.account === undefined
      ? regional
      : regional.replaceAll(`:${env.account}:`, ":${Account}:");
  }
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 1) {
    return undefined;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.Ref === "string") return PSEUDO[node.Ref] ?? `\${Ref:${unhashed(node.Ref)}}`;
  const att = node["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att.every((part) => typeof part === "string")) {
    return `\${GetAtt:${unhashed(String(att[0]))}.${String(att[1])}}`;
  }
  const imported = node["Fn::ImportValue"];
  if (typeof imported === "string") return `\${Import:${unhashed(imported)}}`;
  const sub = node["Fn::Sub"];
  if (typeof sub === "string") {
    // Only pseudo parameters: a `${Resource}` or `${Variable}` isn't something this reads.
    const names = [...sub.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1] ?? "");
    if (!names.every((name) => PSEUDO[name] !== undefined)) return undefined;
    return canonical(
      sub.replace(/\$\{([^}]*)\}/g, (_, name: string) => PSEUDO[name] ?? ""),
      env,
    );
  }
  const join = node["Fn::Join"];
  if (Array.isArray(join) && join[0] === "" && Array.isArray(join[1])) {
    const parts = (join[1] as unknown[]).map((part) => canonical(part, env));
    if (parts.some((part) => part === undefined)) return undefined;
    return canonical(parts.join(""), env);
  }
  return undefined;
}

/** A secret's ARN as `canonical` writes it. */
const secret = (name: string) =>
  "arn:${Partition}:secretsmanager:${Region}:${Account}:secret:" + name;
const PERSON = secret("lgtmoose/person/*");

/**
 * Every statement with a sensitive action the stacks are expected to have, as
 * `effect actions -> resources`, actions in order and resources sorted. Nothing reads
 * `lgtmoose/verify/`, and nothing else is allowed.
 */
const EXPECTED = new Set(
  (
    [
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        [secret("lgtmoose/github-webhook-secret-??????")],
      ],
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        [secret("lgtmoose/github-app-??????")],
      ],
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        [secret("lgtmoose/github-app-oauth-??????")],
      ],
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        [secret("lgtmoose/provider/claude-??????")],
      ],
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        ["${Ref:DatabaseSecretAttachment}"],
      ],
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        ["${Import:Lgtmoose-Data:ExportsOutputRefDatabaseSecretAttachment}"],
      ],
      [
        "Allow",
        ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
        ["${Ref:SigningKey}"],
      ],
      [
        "Allow",
        ["secretsmanager:DescribeSecret", "secretsmanager:ListSecretVersionIds"],
        [secret("lgtmoose/provider/claude-??????")],
      ],
      // People's own credentials (NIC-1231): the dashboard writes them, the control task uses them.
      ["Allow", ["secretsmanager:DescribeSecret"], [PERSON]],
      ["Deny", ["secretsmanager:GetSecretValue"], [PERSON]],
      ["Deny", ["secretsmanager:DeleteSecret"], [PERSON]],
      ["Allow", ["secretsmanager:UntagResource"], [PERSON]],
      ["Allow", ["secretsmanager:UpdateSecretVersionStage"], [PERSON]],
      ["Deny", ["secretsmanager:UpdateSecretVersionStage"], [PERSON]],
      ["Allow", ["secretsmanager:CreateSecret", "secretsmanager:TagResource"], [PERSON]],
      [
        "Allow",
        [
          "secretsmanager:DescribeSecret",
          "secretsmanager:ListSecretVersionIds",
          "secretsmanager:UpdateSecret",
          "secretsmanager:DeleteSecret",
          "secretsmanager:RestoreSecret",
        ],
        [PERSON],
      ],
      [
        "Allow",
        [
          "secretsmanager:DescribeSecret",
          "secretsmanager:ListSecretVersionIds",
          "secretsmanager:GetSecretValue",
          "secretsmanager:PutSecretValue",
        ],
        [PERSON],
      ],
      ["Allow", ["sts:AssumeRole"], ["${GetAtt:ReviewPresignerRole.Arn}"]],
      [
        "Deny",
        ["s3:*"],
        [
          "${Import:Lgtmoose-Data:ExportsOutputFnGetAttArtifacts82DD59A1Arn}/credentials/handoffs/*",
          "${Import:Lgtmoose-Data:ExportsOutputFnGetAttArtifacts82DD59A1Arn}/credentials/refresh/*",
        ],
      ],
    ] as const
  ).map(
    ([effect, actions, resources]) =>
      `${effect} ${actions.join(",")} -> ${[...resources].sort().join(" | ")}`,
  ),
);

/** A property that should be a list, as one: missing is none, anything else one odd entry. */
function listed(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [undefined];
}

/** A policy document's statements, or a problem when it isn't a plain list of objects. */
function statementsOf(document: unknown): Record<string, unknown>[] | string {
  const raw = (document as { Statement?: unknown } | undefined)?.Statement;
  const statements = Array.isArray(raw) ? raw : [raw];
  for (const statement of statements) {
    if (statement === null || typeof statement !== "object" || "Fn::If" in statement) {
      return `a statement that isn't plain: ${JSON.stringify(statement)}`;
    }
  }
  return statements as Record<string, unknown>[];
}

/** Why one statement isn't allowed, or undefined when it is. */
function statementProblem(statement: Record<string, unknown>, env: Env): string | undefined {
  const known = new Set([
    "Sid",
    "Effect",
    "Action",
    "NotAction",
    "Resource",
    "NotResource",
    "Condition",
    "Principal",
  ]);
  const odd = Object.keys(statement).filter((key) => !known.has(key));
  if (odd.length > 0) return `unrecognised keys ${odd.join(", ")}`;
  if (statement.Effect !== "Allow" && statement.Effect !== "Deny") return "an unrecognised Effect";
  const list = (value: unknown) => (Array.isArray(value) ? value : [value]);
  const actionsRaw = list(statement.Action ?? statement.NotAction);
  if (actionsRaw.some((action) => typeof action !== "string")) return "an unrecognised Action";
  const actions = actionsRaw as string[];
  // Every action but those: as wide as `*`.
  if (statement.NotAction !== undefined) return "NotAction, which covers every other action";
  if (!actions.some(sensitive)) return undefined;
  if (statement.NotResource !== undefined) return "NotResource with a sensitive action";
  const resources = list(statement.Resource).map((resource) => canonical(resource, env));
  if (resources.some((resource) => resource === undefined)) return "an unrecognised Resource";
  const key = `${statement.Effect} ${actions.join(",")} -> ${(resources as string[]).sort().join(" | ")}`;
  return EXPECTED.has(key) ? undefined : `not on the allow-list: ${key}`;
}

/**
 * Every problem in the templates' IAM: a statement with a secret, wildcard or escalation action
 * that isn't on the allow-list, anything the scan doesn't recognise (it fails closed), a
 * policy-bearing type it doesn't know, and a managed policy outside its allow-list.
 */
function iamProblems(stacks: Record<string, Resources>, env: Env): string[] {
  const problems: string[] = [];
  for (const [stack, resources] of Object.entries(stacks)) {
    for (const [id, resource] of Object.entries(resources)) {
      const where = `${stack}/${id} (${resource.Type})`;
      const props = resource.Properties ?? {};
      if (!SCANNED.has(resource.Type)) {
        if (
          Object.keys(props).some((key) => /polic/i.test(key)) &&
          !NOT_GRANTS.has(resource.Type)
        ) {
          problems.push(`${where}: a policy-bearing type the scan doesn't know`);
        }
        continue;
      }
      const documents: unknown[] = [];
      if ("PolicyDocument" in props) documents.push(props.PolicyDocument);
      if ("ResourcePolicy" in props) documents.push(props.ResourcePolicy);
      // Anything but a plain list reads as one unrecognised document, so it fails.
      for (const policy of listed(props.Policies)) {
        documents.push((policy as { PolicyDocument?: unknown } | undefined)?.PolicyDocument);
      }
      for (const document of documents) {
        const statements = statementsOf(document);
        if (typeof statements === "string") {
          problems.push(`${where}: ${statements}`);
          continue;
        }
        for (const statement of statements) {
          const problem = statementProblem(statement, env);
          if (problem !== undefined) problems.push(`${where}: ${problem}`);
        }
      }
      for (const arn of listed(props.ManagedPolicyArns)) {
        const text = canonical(arn, env);
        const name =
          text === undefined
            ? undefined
            : /^arn:\$\{Partition\}:iam::aws:policy\/(.+)$/.exec(text)?.[1];
        if (name === undefined || !ALLOWED_MANAGED_POLICIES.has(name)) {
          problems.push(`${where}: a managed policy not on the allow-list: ${JSON.stringify(arn)}`);
        }
      }
    }
  }
  return problems;
}

/** AWS managed policies a role may have: Lambda's logging and VPC access, which read no secret. */
const ALLOWED_MANAGED_POLICIES = new Set([
  "service-role/AWSLambdaBasicExecutionRole",
  "service-role/AWSLambdaVPCAccessExecutionRole",
]);

/** Every template as JSON, with asset hashes and the like left as they are. */
const text = (stacks: Record<string, Resources>) => JSON.stringify(stacks);

describe("verify runs in the stacks", () => {
  it("off: the conversation Lambda has no policy", () => {
    // enabled: false gives no policy (packages/config), which is all the stacks read.
    expect(conversationEnv(off)).not.toHaveProperty(VERIFY_RUNS_ENV);
  });

  it("on: the conversation Lambda gets the policy, and nothing else changes", () => {
    const env = conversationEnv(on);
    expect(readVerifyRunsEnv(String(env[VERIFY_RUNS_ENV]))).toEqual({ repos, hosts });
    const rest = Object.fromEntries(Object.entries(env).filter(([key]) => key !== VERIFY_RUNS_ENV));
    expect(rest).toEqual(conversationEnv(off));
    // Apart from that variable, every stack is the same as with verify runs off.
    const withoutPolicy = text(on).replace(
      `,${JSON.stringify(VERIFY_RUNS_ENV)}:${JSON.stringify(String(env[VERIFY_RUNS_ENV]))}`,
      "",
    );
    expect(withoutPolicy).toBe(text(off));
  });

  it("gives no role access to verify environments, and the review proxy no verify hosts", () => {
    const all = text(on);
    expect(all).not.toContain("lgtmoose/verify");
    // Every secret, wildcard and escalation statement is one the allow-list expects, on or off.
    expect(iamProblems(on, { region: "us-east-1" })).toEqual([]);
    expect(iamProblems(off, { region: "us-east-1" })).toEqual([]);
    expect(all.split(HOST).length - 1).toBe(1);
  });

  it("fails closed on anything it doesn't expect or recognise", () => {
    const env = { region: "us-east-1" };
    const get = "secretsmanager:GetSecretValue";
    const arn = (name: string) => ({
      "Fn::Join": [
        "",
        [
          "arn:",
          { Ref: "AWS::Partition" },
          ":secretsmanager:us-east-1:",
          { Ref: "AWS::AccountId" },
          `:secret:${name}`,
        ],
      ],
    });
    const policy = (statement: unknown, type = "AWS::IAM::Policy"): Record<string, Resources> => ({
      extra: { Grant: { Type: type, Properties: { PolicyDocument: { Statement: [statement] } } } },
    });
    const problems = (statement: unknown, type?: string) =>
      iamProblems(policy(statement, type), env);
    // An expected statement passes; the same actions on anything else don't.
    const expected = {
      Effect: "Allow",
      Action: [get, "secretsmanager:DescribeSecret"],
      Resource: arn("lgtmoose/github-app-??????"),
    };
    expect(problems(expected)).toEqual([]);
    for (const statement of [
      // Wildcards, and grants the allow-list doesn't name.
      { Effect: "Allow", Action: get, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: arn("lgtmoose/*") },
      { Effect: "Allow", Action: get, Resource: arn("lgtmoose/ve*/other/*") },
      { Effect: "Allow", Action: "*", Resource: arn("lgtmoose/github-app-??????") },
      { Effect: "Allow", Action: "secretsmanager:*", Resource: arn("lgtmoose/github-app-??????") },
      { ...expected, Action: [get] },
      // Escalation: a resource policy, an inline or attached policy, assuming another role.
      { Effect: "Allow", Action: "secretsmanager:PutResourcePolicy", Resource: "*" },
      { Effect: "Allow", Action: "iam:PutRolePolicy", Resource: "*" },
      { Effect: "Allow", Action: "iam:AttachRolePolicy", Resource: "*" },
      { Effect: "Allow", Action: "sts:AssumeRole", Resource: "*" },
      // NotResource or NotAction with these actions, whatever they say.
      { Effect: "Allow", Action: get, NotResource: { "Fn::If": ["C", "a", "b"] } },
      { Effect: "Allow", Action: get, NotResource: { Ref: "AWS::AccountId" } },
      { Effect: "Allow", NotAction: "s3:*", Resource: "*" },
      // Intrinsics it doesn't recognise, in Action, Resource or Effect.
      { Effect: "Allow", Action: { "Fn::If": ["C", get, "s3:GetObject"] }, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { "Fn::If": ["C", arn("a"), arn("b")] } },
      {
        Effect: "Allow",
        Action: get,
        Resource: { "Fn::Sub": "arn:aws:secretsmanager:*:*:secret:*" },
      },
      {
        Effect: "Allow",
        Action: get,
        Resource: { "Fn::Select": [0, { "Fn::Split": [",", "a"] }] },
      },
      { Effect: { "Fn::If": ["C", "Allow", "Deny"] }, Action: get, Resource: "*" },
      // A parameter, which could hold any ARN.
      { Effect: "Allow", Action: get, Resource: { Ref: "SecretArnParameter" } },
      // A whole statement inside Fn::If.
      { "Fn::If": ["C", { Effect: "Allow", Action: get, Resource: "*" }, { Ref: "AWS::NoValue" }] },
    ]) {
      expect(problems(statement), JSON.stringify(statement)).toHaveLength(1);
    }
    // Each for its own reason, not only because something else is off.
    expect(
      problems({ "Fn::If": ["C", { Effect: "Allow", Action: get, Resource: "*" }, {}] }),
    ).toEqual([expect.stringContaining("a statement that isn't plain")]);
    expect(problems({ Effect: "Allow", Action: get, NotResource: "*" })).toEqual([
      expect.stringContaining("NotResource with a sensitive action"),
    ]);
    expect(problems({ Effect: "Allow", NotAction: "s3:*", Resource: "*" })).toEqual([
      expect.stringContaining("NotAction"),
    ]);
    // Every policy-bearing IAM type is scanned, a secret's resource policy too.
    for (const type of [
      "AWS::IAM::RolePolicy",
      "AWS::IAM::UserPolicy",
      "AWS::IAM::GroupPolicy",
      "AWS::IAM::ManagedPolicy",
      "AWS::SecretsManager::ResourcePolicy",
    ]) {
      expect(problems({ Effect: "Allow", Action: get, Resource: "*" }, type), type).toHaveLength(1);
    }
    const resourcePolicy = {
      extra: {
        Policy: {
          Type: "AWS::SecretsManager::ResourcePolicy",
          Properties: {
            SecretId: "x",
            ResourcePolicy: {
              Statement: [{ Effect: "Allow", Principal: "*", Action: get, Resource: "*" }],
            },
          },
        },
      },
    };
    expect(iamProblems(resourcePolicy, env)).toHaveLength(1);
    for (const type of ["AWS::IAM::User", "AWS::IAM::Group", "AWS::IAM::Role"]) {
      const holder = (props: Record<string, unknown>) => ({
        extra: { Holder: { Type: type, Properties: props } },
      });
      expect(
        iamProblems(
          holder({
            Policies: [
              { PolicyDocument: { Statement: [{ Effect: "Allow", Action: get, Resource: "*" }] } },
            ],
          }),
          env,
        ),
        type,
      ).toHaveLength(1);
      expect(
        iamProblems(
          holder({ ManagedPolicyArns: ["arn:aws:iam::aws:policy/SecretsManagerReadWrite"] }),
          env,
        ),
        type,
      ).toHaveLength(1);
      // A list it can't read fails too.
      expect(
        iamProblems(holder({ Policies: { "Fn::If": ["C", [], []] } }), env),
        type,
      ).toHaveLength(1);
    }
    // AWS managed policies outside the allow-list, by name or by reference.
    const managed = (arns: unknown[]) => ({
      extra: { Role: { Type: "AWS::IAM::Role", Properties: { ManagedPolicyArns: arns } } },
    });
    const aws = (name: string) => ({
      "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:iam::aws:policy/${name}`]],
    });
    for (const name of [
      "SecretsManagerReadWrite",
      "AdministratorAccess",
      "PowerUserAccess",
      "ReadOnlyAccess",
    ]) {
      expect(iamProblems(managed([aws(name)]), env), name).toHaveLength(1);
    }
    expect(iamProblems(managed([{ Ref: "SomeManagedPolicy" }]), env)).toHaveLength(1);
    expect(iamProblems(managed([aws("service-role/AWSLambdaBasicExecutionRole")]), env)).toEqual(
      [],
    );
    // A policy-bearing type it doesn't know.
    expect(
      iamProblems(
        {
          extra: {
            Domain: { Type: "AWS::OpenSearchService::Domain", Properties: { AccessPolicies: {} } },
          },
        },
        env,
      ),
    ).toHaveLength(1);
  });

  it("finds nothing unexpected in other config shapes, and catches a grant as a concrete env writes it", () => {
    const verify = { enabled: true, repos, hosts };
    const shapes = [
      parseDeployConfig({ ...base, profile: "standard", verify }),
      parseDeployConfig({
        ...base,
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
        verify,
      }),
    ];
    const before = process.env.CDK_DEFAULT_ACCOUNT;
    // With an account, CDK writes it into each ARN as text, as a real deploy's synth does.
    process.env.CDK_DEFAULT_ACCOUNT = ACCOUNT;
    try {
      for (const config of shapes) {
        expect(iamProblems(synth(config), { region: "us-east-1", account: ACCOUNT })).toEqual([]);
      }
      // A grant on lgtmoose/* added to a real role, with the account and region as text.
      const granted = synth(
        parseDeployConfig({ ...base, region: "eu-west-1", verify }),
        (built) => {
          const role = built.workflow?.node.findAll().find((c): c is Role => c instanceof Role);
          if (role === undefined) throw new Error("no role in the workflow stack");
          role.addToPrincipalPolicy(
            new PolicyStatement({
              actions: ["secretsmanager:GetSecretValue"],
              resources: [
                Stack.of(role).formatArn({
                  service: "secretsmanager",
                  resource: "secret",
                  arnFormat: ArnFormat.COLON_RESOURCE_NAME,
                  resourceName: "lgtmoose/*",
                }),
              ],
            }),
          );
        },
      );
      const found = iamProblems(granted, { region: "eu-west-1", account: ACCOUNT });
      expect(found).toHaveLength(1);
      expect(found[0]).toContain("secret:lgtmoose/*");
    } finally {
      if (before === undefined) delete process.env.CDK_DEFAULT_ACCOUNT;
      else process.env.CDK_DEFAULT_ACCOUNT = before;
    }
  }, 600_000);

  it("fits the conversation Lambda's 4 KB with the most repositories, hosts and aliases", () => {
    const policy = String(conversationEnv(on)[VERIFY_RUNS_ENV]);
    expect(policy).toBe(verifyRunsEnv({ repos, hosts }));
    expect(policy.length).toBeGreaterThan(VERIFY_RUNS_ENV_MAX_BYTES - 100);
    expect(policy.length).toBeLessThanOrEqual(VERIFY_RUNS_ENV_MAX_BYTES);
    // Synth would have failed past 4 KB (checkEnvironmentSize); this leaves room to spare too.
    expect(environmentBytes(conversationEnv(on))).toBeLessThan(4096 - 512);
  });

  it("fails synth when the conversation Lambda's environment would pass 4 KB", () => {
    // Past what the config allows, which only a config built by hand can reach.
    const config = parseDeployConfig({ ...base, verify: { enabled: true, repos, hosts } });
    const verify = config.verify;
    if (verify === undefined) throw new Error("no verify");
    verify.repos = repos.map((repo) => `${repo}${"y".repeat(60)}`);
    expect(() => synth(config)).toThrow(
      /conversation Lambda's environment would be about \d+ bytes, past Lambda's 4096\. Largest: LGTMOOSE_VERIFY_RUNS \(\d+ bytes\).*\. Fewer or shorter verify\.repos and verify\.hosts, or fewer commandAliases, in lgtmoose\.config\.ts bring it under\./,
    );
  });
});
