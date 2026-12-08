import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, ArnFormat, Stack } from "aws-cdk-lib";
import { CfnPolicy, PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { environmentBytes } from "./lambda.js";

/**
 * Verify runs (NIC-1319) in the stacks. Off, the default, the conversation Lambda has no policy.
 * On, it's the only change: the Lambda learns which repositories may ask, and no role anywhere
 * can read a verify environment. The runner's own access is NIC-1321's.
 */

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;
/** Every stack's resources, by stack name. */
type Templates = Record<string, Resources>;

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
const verify = { enabled: true, repos, hosts };

/** The config shapes the IAM scan runs on. Lean is the default; personal has personal providers. */
const CONFIGS = {
  lean: parseDeployConfig({ ...base, verify }),
  standard: parseDeployConfig({ ...base, profile: "standard", verify }),
  personal: parseDeployConfig({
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
};
type Shape = keyof typeof CONFIGS;

/** An account ID for the tests: twelve digits, as CDK writes one into an ARN. */
const ACCOUNT = "1".repeat(12);

/** Where the apps write their assemblies; removed after the tests. */
let outdir: string;

/** An app that skips asset bundling, written under `outdir`. */
function testApp(): App {
  return new App({
    outdir: mkdtempSync(join(outdir, "app-")),
    context: { "aws:cdk:bundling-stacks": [] },
  });
}

/** Every stack the app synthesizes, nested assemblies too: not only the ones `buildApp` returns. */
function templatesOf(app: App): Templates {
  return Object.fromEntries(
    app
      .synth()
      .stacksRecursively.map((stack) => [stack.stackName, stack.template.Resources as Resources]),
  );
}

function synth(
  config: DeployConfig,
  tweak?: (stacks: ReturnType<typeof buildApp>, app: App) => void,
): Templates {
  const app = testApp();
  const stacks = buildApp(config, app);
  tweak?.(stacks, app);
  return templatesOf(app);
}

const savedEnv = {
  CDK_DEFAULT_ACCOUNT: process.env.CDK_DEFAULT_ACCOUNT,
  CDK_DEFAULT_REGION: process.env.CDK_DEFAULT_REGION,
};
let off: Templates;
let on: Templates;
const shapes = {} as Record<Shape, Templates>;

beforeAll(() => {
  outdir = mkdtempSync(join(tmpdir(), "cdk-test-verify-runs-"));
  // The same whatever the shell exports: CDK writes this account into each ARN as text, as a
  // real deploy's synth does, and the region comes from the config.
  process.env.CDK_DEFAULT_ACCOUNT = ACCOUNT;
  delete process.env.CDK_DEFAULT_REGION;
  off = synth(parseDeployConfig(base));
  on = synth(CONFIGS.lean);
  shapes.lean = on;
  shapes.standard = synth(CONFIGS.standard);
  shapes.personal = synth(CONFIGS.personal);
}, 300_000);

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(outdir, { recursive: true, force: true });
}, 120_000);

function conversationEnv(templates: Templates): Record<string, unknown> {
  const fn = Object.values(templates["Lgtmoose-Workflow"] ?? {}).find(
    (resource) =>
      resource.Type === "AWS::Lambda::Function" &&
      resource.Properties?.Description === "Handles @lgtmoose commands in pull request comments.",
  );
  if (fn === undefined) throw new Error("no conversation Lambda");
  return (
    (fn.Properties?.Environment as { Variables: Record<string, unknown> } | undefined)?.Variables ??
    {}
  );
}

/** Where a stack's ARNs put the region and account as text: the config's region, `ACCOUNT`. */
interface Env {
  region: string;
  account: string;
}
const envOf = (config: DeployConfig): Env => ({ region: config.region, account: ACCOUNT });

/**
 * Actions that read or manage secrets, change IAM or assume a role, or change what runs, as
 * globs. Any `*` or service wildcard counts too (`sensitive`).
 */
const SENSITIVE = [
  "secretsmanager:*",
  "iam:*",
  "sts:*",
  "cloudformation:create*",
  "cloudformation:update*",
  "cloudformation:delete*",
  "cloudformation:execute*",
  "lambda:updatefunctioncode",
  "lambda:updatefunctionconfiguration",
  "ssm:sendcommand",
];
/** IAM and STS actions that only read, and so aren't sensitive. */
const READ_ONLY = new Set(["sts:getcalleridentity"]);

/** Whether two globs (`*`, `?`) can match the same text. */
function overlaps(a: string, b: string): boolean {
  if (a === "" || b === "") return /^\**$/.test(a + b);
  if (a.startsWith("*")) return overlaps(a.slice(1), b) || overlaps(a, b.slice(1));
  if (b.startsWith("*")) return overlaps(b, a);
  return (a[0] === b[0] || a[0] === "?" || b[0] === "?") && overlaps(a.slice(1), b.slice(1));
}

/** Whether an action, or any action a wildcard in it matches, is sensitive. */
function sensitive(action: string): boolean {
  const lower = action.toLowerCase();
  const [service = "", name] = lower.split(":");
  if (name === undefined || /[*?]/.test(service)) return true;
  return !READ_ONLY.has(lower) && SENSITIVE.some((glob) => overlaps(lower, glob));
}

/** Where a policy applies: the identities it's attached to, by the property that names them. */
const ATTACHED: Record<string, Record<string, string>> = {
  "AWS::IAM::Policy": {
    Roles: "AWS::IAM::Role",
    Users: "AWS::IAM::User",
    Groups: "AWS::IAM::Group",
  },
  "AWS::IAM::ManagedPolicy": {
    Roles: "AWS::IAM::Role",
    Users: "AWS::IAM::User",
    Groups: "AWS::IAM::Group",
  },
  "AWS::IAM::RolePolicy": { RoleName: "AWS::IAM::Role" },
  "AWS::IAM::UserPolicy": { UserName: "AWS::IAM::User" },
  "AWS::IAM::GroupPolicy": { GroupName: "AWS::IAM::Group" },
};
/** Types whose statements are scanned, and the properties that hold them. */
const DOCUMENTS: Record<string, string[]> = {
  ...Object.fromEntries(Object.keys(ATTACHED).map((type) => [type, ["PolicyDocument"]])),
  "AWS::IAM::Role": ["AssumeRolePolicyDocument", "Policies"],
  "AWS::IAM::User": ["Policies"],
  "AWS::IAM::Group": ["Policies"],
  "AWS::SecretsManager::ResourcePolicy": ["ResourcePolicy"],
};
/**
 * Types with a `Polic...` property that grant no identity anything: a bucket's or a queue's own
 * policy governs only that bucket or queue, and the rest aren't IAM policies at all.
 */
const NOT_GRANTS = new Set([
  "AWS::S3::BucketPolicy",
  "AWS::SQS::Queue",
  "AWS::SQS::QueuePolicy",
  "AWS::CloudFront::ResponseHeadersPolicy",
  // A key's policy governs that key only (here, the personal handoff key).
  "AWS::KMS::Key",
]);
/** Grants the scan can't follow: another template, or a user's group set outside the user. */
const UNFOLLOWED = new Set(["AWS::CloudFormation::Stack", "AWS::IAM::UserToGroupAddition"]);

/**
 * Intrinsics as `canonical` writes them, between ⟪ and ⟫. A literal holding either is
 * unrecognised, so no literal can read as an intrinsic.
 */
const intrinsic = (text: string) => `⟪${text}⟫`;
/** Pseudo parameters as `canonical` writes them. */
const PSEUDO: Record<string, string> = {
  "AWS::Partition": intrinsic("Partition"),
  "AWS::Region": intrinsic("Region"),
  "AWS::AccountId": intrinsic("Account"),
  "AWS::URLSuffix": intrinsic("URLSuffix"),
};
const LITERAL = /^[^⟪⟫]*$/;

/** A logical ID or export name without CDK's hash suffix, which changes with the stack. */
const unhashed = (id: string) => id.replace(/[A-F0-9]{8,}$/, "");

/**
 * A value as plain text, from only the forms CDK writes: text, `Ref`, `Fn::GetAtt`,
 * `Fn::ImportValue`, `Fn::Sub` of pseudo parameters and `Fn::Join`. Anything else is undefined:
 * unrecognised. The stack's region and account, as text in an ARN, read as pseudo parameters.
 */
function canonical(value: unknown, env: Env): string | undefined {
  return marked(value)
    ?.replaceAll(`:${env.region}:`, `:${PSEUDO["AWS::Region"]}:`)
    .replaceAll(`:${env.account}:`, `:${PSEUDO["AWS::AccountId"]}:`);
}

/** `canonical` before the region and account are written as pseudo parameters. */
function marked(value: unknown): string | undefined {
  if (typeof value === "string") return LITERAL.test(value) ? value : undefined;
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 1) {
    return undefined;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.Ref === "string") {
    return PSEUDO[node.Ref] ?? intrinsic(`Ref:${unhashed(node.Ref)}`);
  }
  const att = node["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att.every((part) => typeof part === "string")) {
    return intrinsic(`GetAtt:${unhashed(String(att[0]))}.${String(att[1])}`);
  }
  const imported = node["Fn::ImportValue"];
  if (typeof imported === "string") return intrinsic(`Import:${unhashed(imported)}`);
  const sub = node["Fn::Sub"];
  if (typeof sub === "string" && LITERAL.test(sub)) {
    // Only pseudo parameters: a `${Resource}` or `${Variable}` isn't something this reads.
    const names = [...sub.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1] ?? "");
    if (!names.every((name) => PSEUDO[name] !== undefined)) return undefined;
    return sub.replace(/\$\{([^}]*)\}/g, (_, name: string) => PSEUDO[name] ?? "");
  }
  const join = node["Fn::Join"];
  if (Array.isArray(join) && join[0] === "" && Array.isArray(join[1])) {
    const parts = (join[1] as unknown[]).map(marked);
    return parts.some((part) => part === undefined) ? undefined : parts.join("");
  }
  return undefined;
}

/**
 * A value in one form, so equal statements compare equal: each leaf (text or intrinsic) through
 * `leaf`, object keys sorted, lists sorted with repeats dropped, and a one-item list as its item.
 * Undefined when any leaf is.
 */
function normal(value: unknown, leaf: (value: unknown) => string | undefined): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => normal(item, leaf));
    if (items.includes(undefined)) return undefined;
    const sorted = [...new Set(items.map((item) => JSON.stringify(item)))].sort();
    const parsed = sorted.map((item) => JSON.parse(item) as unknown);
    return parsed.length === 1 ? parsed[0] : parsed;
  }
  if (value === null || typeof value !== "object") return leaf(value);
  const keys = Object.keys(value).sort();
  if (keys.length === 1 && (keys[0] === "Ref" || keys[0]?.startsWith("Fn::"))) return leaf(value);
  const entries = keys.map((key) => [key, normal((value as Record<string, unknown>)[key], leaf)]);
  return entries.some(([, inner]) => inner === undefined) ? undefined : Object.fromEntries(entries);
}

/**
 * The allow-list's key for a statement: who holds it (the role, user, group or resource policy
 * it's attached to, by type and stack/logical ID), then the whole statement but its Sid.
 */
function statementKey(
  holder: string,
  statement: Record<string, unknown>,
  leaf: (value: unknown) => string | undefined,
): string | undefined {
  const shape = normal(
    Object.fromEntries(Object.entries(statement).filter(([key]) => key !== "Sid")),
    leaf,
  );
  return shape === undefined ? undefined : `${holder} ${JSON.stringify(shape)}`;
}

/** A list property as one: missing is none, and anything else one item. */
function listed(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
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

/** The logical ID a `Ref` or `Fn::GetAtt [id, Arn]` names, or undefined for anything else. */
function target(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 1) {
    return undefined;
  }
  const node = value as Record<string, unknown>;
  const att = node["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att[1] === "Arn") return String(att[0]);
  return typeof node.Ref === "string" ? node.Ref : undefined;
}

/** Every value under a key that names roles (`Role`, `RoleArn`, `TaskRoleArn`, `Roles`...). */
function roleReferences(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(roleReferences);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    /Roles?(Arn)?$/.test(key) ? listed(inner) : roleReferences(inner),
  );
}

interface Scan {
  problems: string[];
  /** Allow-list entries for this config shape that no statement matched. */
  unused: string[];
}

/**
 * Every problem in the templates' IAM, failing closed:
 * - a sensitive statement (`sensitive`, or any `NotAction`) that isn't on the shape's
 *   allow-list exactly, held where the allow-list says;
 * - a role reference that isn't a role in the templates (a literal ARN, an import);
 * - a policy attached to anything but a role, user or group in the templates;
 * - a custom resource whose handler isn't a Lambda in the templates;
 * - a nested stack, a user's groups, and a policy-bearing type the scan doesn't know;
 * - anything it doesn't recognise, and a managed policy outside its allow-list.
 */
function scan(templates: Templates, env: Env, shape: Shape = "lean"): Scan {
  const expected = expectedFor(shape);
  const used = new Set<string>();
  const problems: string[] = [];
  for (const [stack, resources] of Object.entries(templates)) {
    const holder = (type: string, id: string) => `${type} ${stack}/${unhashed(id)}`;
    for (const [id, resource] of Object.entries(resources)) {
      const problem = (text: string) => problems.push(`${stack}/${id} (${resource.Type}): ${text}`);
      const props = resource.Properties ?? {};
      if (
        UNFOLLOWED.has(resource.Type) ||
        (resource.Type === "AWS::IAM::User" && "Groups" in props)
      ) {
        problem("grants the scan can't follow");
      }
      if (
        resource.Type.startsWith("Custom::") ||
        resource.Type === "AWS::CloudFormation::CustomResource"
      ) {
        const token: unknown = props.ServiceToken;
        const handler = "Fn::GetAtt" in Object(token) ? target(token) : undefined;
        if (resources[handler ?? ""]?.Type !== "AWS::Lambda::Function") {
          problem(`a custom resource whose handler isn't a Lambda in the templates`);
        }
      }
      const attached = ATTACHED[resource.Type];
      const holders: string[] = [];
      if (attached === undefined) {
        for (const reference of roleReferences(props)) {
          if (resources[target(reference) ?? ""]?.Type !== "AWS::IAM::Role") {
            problem(`a role that isn't a role in the templates: ${JSON.stringify(reference)}`);
          }
        }
      } else {
        for (const [key, type] of Object.entries(attached)) {
          for (const reference of listed(props[key])) {
            const name = target(reference) ?? "";
            if (resources[name]?.Type === type) {
              holders.push(holder(type, name));
            } else {
              problem(`${key} that isn't a ${type} in the templates: ${JSON.stringify(reference)}`);
            }
          }
        }
      }
      // Unattached, a policy grants nothing; it's still held to the allow-list, as itself.
      if (holders.length === 0) holders.push(holder(resource.Type, id));
      const keys = DOCUMENTS[resource.Type];
      if (keys === undefined) {
        if (
          Object.keys(props).some((key) => /polic/i.test(key)) &&
          !NOT_GRANTS.has(resource.Type)
        ) {
          problem("a policy-bearing type the scan doesn't know");
        }
        continue;
      }
      // Anything but a plain list reads as one unrecognised document, so it fails.
      const documents = keys.flatMap((key) =>
        key === "Policies"
          ? listed(props.Policies).map(
              (policy) => (policy as { PolicyDocument?: unknown } | undefined)?.PolicyDocument,
            )
          : listed(props[key]),
      );
      for (const document of documents) {
        const statements = statementsOf(document);
        if (typeof statements === "string") {
          problem(statements);
          continue;
        }
        for (const statement of statements) {
          for (const held of holders) {
            const found = statementProblem(held, statement, env, expected, used);
            if (found !== undefined) problem(found);
          }
        }
      }
      for (const arn of listed(props.ManagedPolicyArns)) {
        const text = canonical(arn, env);
        const name = text?.match(/^arn:⟪Partition⟫:iam::aws:policy\/(.+)$/)?.[1];
        if (name === undefined || !ALLOWED_MANAGED_POLICIES.has(name)) {
          problem(`a managed policy not on the allow-list: ${JSON.stringify(arn)}`);
        }
      }
    }
  }
  return { problems, unused: [...expected].filter((key) => !used.has(key)) };
}

/** Why one statement isn't allowed, or undefined when it is. */
function statementProblem(
  holder: string,
  statement: Record<string, unknown>,
  env: Env,
  expected: Set<string>,
  used: Set<string>,
): string | undefined {
  const known = [
    "Sid",
    "Effect",
    "Action",
    "NotAction",
    "Resource",
    "NotResource",
    "Condition",
    "Principal",
    "NotPrincipal",
  ];
  const odd = Object.keys(statement).filter((key) => !known.includes(key));
  if (odd.length > 0) return `unrecognised keys ${odd.join(", ")}`;
  if (statement.Effect !== "Allow" && statement.Effect !== "Deny") return "an unrecognised Effect";
  const actions = [...listed(statement.Action), ...listed(statement.NotAction)];
  if (actions.some((action) => typeof action !== "string")) return "an unrecognised Action";
  // NotAction covers every other action, so it's as wide as `*`.
  if (statement.NotAction === undefined && !(actions as string[]).some(sensitive)) return undefined;
  const key = statementKey(holder, statement, (value) => canonical(value, env));
  if (key === undefined) return `an unrecognised value: ${JSON.stringify(statement)}`;
  if (!expected.has(key)) return `not on the allow-list: ${key}`;
  used.add(key);
  return undefined;
}

/** AWS managed policies a role may have: Lambda's logging and VPC access, which read no secret. */
const ALLOWED_MANAGED_POLICIES = new Set([
  "service-role/AWSLambdaBasicExecutionRole",
  "service-role/AWSLambdaVPCAccessExecutionRole",
]);

/** Every template as JSON, with asset hashes and the like left as they are. */
const text = (templates: Templates) => JSON.stringify(templates);

/** A secret's ARN as `canonical` writes it. */
const secret = (name: string) =>
  `arn:${PSEUDO["AWS::Partition"]}:secretsmanager:${PSEUDO["AWS::Region"]}:${PSEUDO["AWS::AccountId"]}:secret:${name}`;
const PERSON = secret("lgtmoose/person/*");
const READ = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"];
const DATABASE = intrinsic("Import:Lgtmoose-Data:ExportsOutputRefDatabaseSecretAttachment");
const role = (path: string) => `AWS::IAM::Role Lgtmoose-${path}`;
const grant = (Effect: string, Action: unknown, Resource: unknown, Condition?: unknown) => ({
  Effect,
  Action,
  Resource,
  ...(Condition === undefined ? {} : { Condition }),
});
/** A role's trust in an AWS service, with the condition a scheduler or state machine adds. */
const trust = (service: string, Condition?: unknown) => ({
  Effect: "Allow",
  Action: "sts:AssumeRole",
  Principal: { Service: `${service}.amazonaws.com` },
  ...(Condition === undefined ? {} : { Condition }),
});
/** A trust condition: only this account, and only from `arn`, compared with `operator`. */
const fromThisAccount = (arn: string, operator = "StringEquals") => {
  const condition: Record<string, Record<string, string>> = {
    StringEquals: { "aws:SourceAccount": ACCOUNT },
  };
  condition[operator] = { ...condition[operator], "aws:SourceArn": arn };
  return condition;
};
const DASHBOARD = role("Dashboard/DashboardApiFunctionServiceRole");
const CONTROL = role("Workflow/ControlTaskTaskRole");
const RECONCILE = role("Workflow/ReconcileFunctionServiceRole");
const PRESIGN = role("Workflow/ReviewPresignFunctionServiceRole");
const STATE_MACHINE = role("Workflow/ReviewStateMachineRole");
const ARN = (path: string) => intrinsic(`GetAtt:${path}.Arn`);

const ALL: Shape[] = ["lean", "standard", "personal"];
/** A shared provider: the deployment's own Claude secret. */
const SHARED: Shape[] = ["lean", "standard"];
const PERSONAL: Shape[] = ["personal"];

/**
 * Every sensitive statement the stacks are expected to have, the config shapes that have it,
 * and every role that holds it. Nothing reads `lgtmoose/verify/`, and nothing else is allowed.
 * Each entry must be used in each shape it lists.
 */
const EXPECTED: { shapes: Shape[]; holders: string[]; statement: Record<string, unknown> }[] = [
  // Who may assume each role.
  {
    shapes: ALL,
    holders: [
      role("Api/GatewayFunctionServiceRole"),
      role("Dashboard/CustomCDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756CServiceRole"),
      role("Dashboard/CustomS3AutoDeleteObjectsCustomResourceProviderRole"),
      DASHBOARD,
      role("Data/LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8aServiceRole"),
      role("Data/MigrateFunctionServiceRole"),
      role("Data/MigrateProviderframeworkonEventServiceRole"),
      role("Network/AWS679f53fac002430cb0da5b7982bd2287ServiceRole"),
      role("Workflow/ConversationFunctionServiceRole"),
      role("Workflow/DispatchFunctionServiceRole"),
      role("Workflow/LearningsSyncFunctionServiceRole"),
      RECONCILE,
      role("Workflow/ReviewBrokerFunctionServiceRole"),
      PRESIGN,
    ],
    statement: trust("lambda"),
  },
  {
    shapes: SHARED,
    holders: [role("Workflow/CredentialHealthFunctionServiceRole")],
    statement: trust("lambda"),
  },
  {
    shapes: ["lean", "personal"],
    holders: [role("Network/VpcpublicSubnet1NatInstanceInstanceRole")],
    statement: trust("ec2"),
  },
  {
    shapes: ALL,
    holders: [
      role("Proxy/TaskExecutionRole"),
      role("Proxy/TaskTaskRole"),
      role("Workflow/ControlTaskExecutionRole"),
      CONTROL,
    ],
    statement: trust("ecs-tasks"),
  },
  {
    shapes: SHARED,
    holders: [
      role("Workflow/SandboxclaudeTaskExecutionRole"),
      role("Workflow/SandboxclaudeTaskTaskRole"),
    ],
    statement: trust("ecs-tasks"),
  },
  {
    shapes: PERSONAL,
    holders: [
      role("Workflow/PersonalSandboxclaudeTaskExecutionRole"),
      role("Workflow/PersonalSandboxclaudeTaskTaskRole"),
      role("Workflow/SandboxbedrockTaskExecutionRole"),
      role("Workflow/SandboxbedrockTaskTaskRole"),
    ],
    statement: trust("ecs-tasks"),
  },
  {
    shapes: ALL,
    holders: [STATE_MACHINE],
    statement: trust(
      "states",
      fromThisAccount(
        `arn:${PSEUDO["AWS::Partition"]}:states:${PSEUDO["AWS::Region"]}:${PSEUDO["AWS::AccountId"]}:stateMachine:*`,
        "ArnLike",
      ),
    ),
  },
  ...[
    { shapes: ALL, holders: ["55debf", "dad7bb"] },
    { shapes: SHARED, holders: ["50cd8c"] },
  ].map(({ shapes, holders }) => ({
    shapes,
    holders: holders.map((hash) => role(`Workflow/SchedulerRoleForTarget${hash}`)),
    statement: trust(
      "scheduler",
      fromThisAccount(
        `arn:${PSEUDO["AWS::Partition"]}:scheduler:${PSEUDO["AWS::Region"]}:${PSEUDO["AWS::AccountId"]}:schedule-group/default`,
      ),
    ),
  })),
  {
    shapes: ALL,
    holders: [role("Workflow/ReviewPresignerRole")],
    statement: {
      Effect: "Allow",
      Action: "sts:AssumeRole",
      Principal: { AWS: ARN("ReviewPresignFunctionServiceRole") },
    },
  },
  // The deployment's secrets.
  {
    shapes: ALL,
    holders: [role("Api/GatewayFunctionServiceRole")],
    statement: grant("Allow", READ, secret("lgtmoose/github-webhook-secret-??????")),
  },
  {
    shapes: ALL,
    holders: [
      CONTROL,
      role("Workflow/ConversationFunctionServiceRole"),
      role("Workflow/LearningsSyncFunctionServiceRole"),
      RECONCILE,
    ],
    statement: grant("Allow", READ, secret("lgtmoose/github-app-??????")),
  },
  {
    shapes: ALL,
    holders: [DASHBOARD],
    statement: grant("Allow", READ, secret("lgtmoose/github-app-oauth-??????")),
  },
  {
    shapes: ALL,
    holders: [DASHBOARD],
    statement: grant("Allow", READ, intrinsic("Ref:SigningKey")),
  },
  {
    shapes: ALL,
    holders: [role("Data/MigrateFunctionServiceRole")],
    statement: grant("Allow", READ, intrinsic("Ref:DatabaseSecretAttachment")),
  },
  {
    shapes: ALL,
    holders: [
      DASHBOARD,
      CONTROL,
      role("Workflow/ConversationFunctionServiceRole"),
      role("Workflow/DispatchFunctionServiceRole"),
      role("Workflow/LearningsSyncFunctionServiceRole"),
      RECONCILE,
    ],
    statement: grant("Allow", READ, DATABASE),
  },
  {
    shapes: SHARED,
    holders: [role("Workflow/SandboxclaudeTaskExecutionRole")],
    statement: grant("Allow", READ, secret("lgtmoose/provider/claude-??????")),
  },
  {
    shapes: SHARED,
    holders: [
      role("Workflow/CredentialHealthFunctionServiceRole"),
      role("Workflow/ReviewBrokerFunctionServiceRole"),
    ],
    statement: grant(
      "Allow",
      ["secretsmanager:DescribeSecret", "secretsmanager:ListSecretVersionIds"],
      secret("lgtmoose/provider/claude-??????"),
    ),
  },
  // People's own credentials (NIC-1231): the dashboard writes them, whatever the providers.
  ...[
    grant("Deny", "secretsmanager:GetSecretValue", PERSON),
    grant("Deny", "secretsmanager:DeleteSecret", PERSON, {
      Bool: { "secretsmanager:ForceDeleteWithoutRecovery": "true" },
    }),
    grant("Deny", "secretsmanager:DeleteSecret", PERSON, {
      NumericLessThan: { "secretsmanager:RecoveryWindowInDays": "7" },
    }),
    grant("Allow", "secretsmanager:UntagResource", PERSON, {
      "ForAllValues:StringEquals": { "aws:TagKeys": ["lgtmoose:auth"] },
    }),
    grant("Allow", "secretsmanager:UpdateSecretVersionStage", PERSON, {
      StringEquals: { "secretsmanager:VersionStage": "AWSPREVIOUS" },
    }),
    grant("Deny", "secretsmanager:UpdateSecretVersionStage", PERSON, {
      StringEquals: { "secretsmanager:VersionStage": "AWSCURRENT" },
    }),
    grant("Allow", ["secretsmanager:CreateSecret", "secretsmanager:TagResource"], PERSON, {
      StringEquals: { "aws:RequestTag/lgtmoose:kind": "person-credential" },
    }),
    grant(
      "Allow",
      [
        "secretsmanager:DescribeSecret",
        "secretsmanager:ListSecretVersionIds",
        "secretsmanager:UpdateSecret",
        "secretsmanager:DeleteSecret",
        "secretsmanager:RestoreSecret",
      ],
      PERSON,
    ),
  ].map((granted) => ({ shapes: ALL, holders: [DASHBOARD], statement: granted })),
  // Only with a personal provider do the control task, reconcile and broker use them.
  {
    shapes: PERSONAL,
    holders: [CONTROL, RECONCILE],
    statement: grant("Allow", "secretsmanager:DescribeSecret", PERSON),
  },
  {
    shapes: PERSONAL,
    holders: [CONTROL, RECONCILE],
    statement: grant("Deny", "secretsmanager:GetSecretValue", PERSON),
  },
  {
    shapes: PERSONAL,
    holders: [role("Workflow/ReviewBrokerFunctionServiceRole")],
    statement: grant(
      "Allow",
      [
        "secretsmanager:DescribeSecret",
        "secretsmanager:ListSecretVersionIds",
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      PERSON,
    ),
  },
  // Roles the review state machine starts tasks with, and the presigner the broker assumes.
  ...[
    { shapes: ALL, task: "ControlTask" },
    { shapes: SHARED, task: "SandboxclaudeTask" },
    { shapes: PERSONAL, task: "PersonalSandboxclaudeTask" },
    { shapes: PERSONAL, task: "SandboxbedrockTask" },
  ].map(({ shapes, task }) => ({
    shapes,
    holders: [STATE_MACHINE],
    statement: grant("Allow", "iam:PassRole", [
      ARN(`${task}ExecutionRole`),
      ARN(`${task}TaskRole`),
    ]),
  })),
  {
    shapes: ALL,
    holders: [PRESIGN],
    statement: grant("Allow", "sts:AssumeRole", ARN("ReviewPresignerRole")),
  },
];

/** The allow-list keys for one config shape. */
function expectedFor(shape: Shape): Set<string> {
  return new Set(
    EXPECTED.filter((entry) => entry.shapes.includes(shape)).flatMap(({ holders, statement }) =>
      holders.map((holder) =>
        String(
          statementKey(holder, statement, (value) =>
            typeof value === "string" ? value : undefined,
          ),
        ),
      ),
    ),
  );
}

type Statement = Record<string, unknown>;

/** Every statement in a template's IAM documents, trust documents too, to change in place. */
function statementsIn(templates: Templates): { stack: string; id: string; statement: Statement }[] {
  return Object.entries(templates).flatMap(([stack, resources]) =>
    Object.entries(resources).flatMap(([id, resource]) => {
      const props = resource.Properties ?? {};
      const documents = [
        props.PolicyDocument,
        props.AssumeRolePolicyDocument,
        ...listed(props.Policies).map(
          (policy) => (policy as { PolicyDocument?: unknown }).PolicyDocument,
        ),
      ];
      return documents.flatMap((document) =>
        listed((document as { Statement?: unknown } | undefined)?.Statement).map((statement) => ({
          stack,
          id,
          statement: statement as Statement,
        })),
      );
    }),
  );
}

/** A copy of the templates, with `change` made to the one statement `pick` selects. */
function changed(
  templates: Templates,
  pick: (statement: Statement, id: string) => boolean,
  change: (statement: Statement, copy: Templates) => void,
): Templates {
  const copy = structuredClone(templates);
  const picked = statementsIn(copy).filter(({ statement, id }) => pick(statement, id));
  if (picked.length !== 1) throw new Error(`picked ${picked.length} statements, not 1`);
  change(picked[0]?.statement ?? {}, copy);
  return copy;
}

/** A statement's text as the template writes it, to pick by. */
const says = (statement: Statement, ...parts: string[]) =>
  parts.every((part) => JSON.stringify(statement).includes(part));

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
    expect(all.split(HOST).length - 1).toBe(1);
    // Every sensitive statement in every stack is on the allow-list, and every entry is used.
    for (const shape of Object.keys(CONFIGS) as Shape[]) {
      expect(scan(shapes[shape], envOf(CONFIGS[shape]), shape), shape).toEqual({
        problems: [],
        unused: [],
      });
    }
    expect(scan(off, envOf(CONFIGS.lean))).toEqual({ problems: [], unused: [] });
    // Without a personal provider, the control task, reconcile and broker may not use them.
    const lean = scan(shapes.personal, envOf(CONFIGS.personal), "lean").problems;
    expect(lean.filter((problem) => problem.includes("lgtmoose/person/*"))).toHaveLength(5);
  });

  it("fails closed on anything it doesn't expect or recognise", () => {
    const env = { region: "us-east-1", account: ACCOUNT };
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
    // A policy on the conversation Lambda's role, as the allow-list names it.
    const ROLE = "ConversationFunctionServiceRoleBBAB46E1";
    const policy = (statement: unknown, type = "AWS::IAM::Policy"): Templates => ({
      "Lgtmoose-Workflow": {
        [ROLE]: { Type: "AWS::IAM::Role", Properties: {} },
        Grant: {
          Type: type,
          Properties: { Roles: [{ Ref: ROLE }], PolicyDocument: { Statement: [statement] } },
        },
      },
    });
    const problems = (statement: unknown) => scan(policy(statement), env).problems;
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
      // Anything else in the statement: a condition, a principal.
      { ...expected, Condition: { Bool: { "aws:ViaAWSService": "true" } } },
      { ...expected, Principal: "*" },
      // Escalation: a resource policy, an inline or attached policy, assuming another role.
      { Effect: "Allow", Action: "secretsmanager:PutResourcePolicy", Resource: "*" },
      { Effect: "Allow", Action: "iam:PutRolePolicy", Resource: "*" },
      { Effect: "Allow", Action: "iam:AttachRolePolicy", Resource: "*" },
      { Effect: "Allow", Action: "sts:AssumeRole", Resource: "*" },
      // NotResource or NotAction, whatever they say.
      { Effect: "Allow", Action: get, NotResource: { "Fn::If": ["C", "a", "b"] } },
      { Effect: "Allow", Action: get, NotResource: { Ref: "AWS::AccountId" } },
      { Effect: "Allow", Action: get, NotResource: "*" },
      { Effect: "Allow", NotAction: "s3:*", Resource: "*" },
      // Intrinsics it doesn't recognise, in Action, Resource or Effect.
      { Effect: "Allow", Action: { "Fn::If": ["C", get, "s3:GetObject"] }, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { "Fn::If": ["C", arn("a"), arn("b")] } },
      {
        Effect: "Allow",
        Action: get,
        Resource: { "Fn::Sub": "arn:aws:secretsmanager:*:*:secret:${Name}" },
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
    expect(problems({ Effect: "Allow", NotAction: "s3:*", Resource: "*" })).toEqual([
      expect.stringContaining(
        'not on the allow-list: AWS::IAM::Role Lgtmoose-Workflow/ConversationFunctionServiceRole {"Effect":"Allow","NotAction":"s3:*"',
      ),
    ]);
    // Every policy-bearing IAM type is scanned, a secret's resource policy too.
    for (const type of [
      "AWS::IAM::RolePolicy",
      "AWS::IAM::UserPolicy",
      "AWS::IAM::GroupPolicy",
      "AWS::IAM::ManagedPolicy",
      "AWS::SecretsManager::ResourcePolicy",
    ]) {
      // Unattached, each is held as itself, which the allow-list doesn't name.
      const key = type.endsWith("::ResourcePolicy") ? "ResourcePolicy" : "PolicyDocument";
      const unattached = {
        extra: { Grant: { Type: type, Properties: { [key]: { Statement: [expected] } } } },
      };
      expect(scan(unattached, env).problems, type).toHaveLength(1);
    }
    // A resource policy open to anyone.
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
    expect(scan(resourcePolicy, env).problems).toEqual([
      expect.stringContaining('"Principal":"*"'),
    ]);
    for (const type of ["AWS::IAM::User", "AWS::IAM::Group", "AWS::IAM::Role"]) {
      const holder = (props: Record<string, unknown>) => ({
        extra: { Holder: { Type: type, Properties: props } },
      });
      expect(
        scan(
          holder({
            Policies: [
              { PolicyDocument: { Statement: [{ Effect: "Allow", Action: get, Resource: "*" }] } },
            ],
          }),
          env,
        ).problems,
        type,
      ).toHaveLength(1);
      expect(
        scan(
          holder({ ManagedPolicyArns: ["arn:aws:iam::aws:policy/SecretsManagerReadWrite"] }),
          env,
        ).problems,
        type,
      ).toHaveLength(1);
      // A list it can't read fails too.
      expect(
        scan(holder({ Policies: { "Fn::If": ["C", [], []] } }), env).problems,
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
      expect(scan(managed([aws(name)]), env).problems, name).toHaveLength(1);
    }
    expect(scan(managed([{ Ref: "SomeManagedPolicy" }]), env).problems).toHaveLength(1);
    expect(scan(managed([aws("service-role/AWSLambdaBasicExecutionRole")]), env).problems).toEqual(
      [],
    );
    // A policy-bearing type it doesn't know.
    const domain = { Type: "AWS::OpenSearchService::Domain", Properties: { AccessPolicies: {} } };
    expect(scan({ extra: { Domain: domain } }, env).problems).toHaveLength(1);
  });

  it("holds each statement to its holder, its condition and its principal", () => {
    const env = envOf(CONFIGS.personal);
    // The problems in the personal templates once `change` is made to the statement `pick` picks.
    const after = (
      pick: (statement: Statement, id: string) => boolean,
      change: (statement: Statement, copy: Templates) => void,
    ) => scan(changed(shapes.personal, pick, change), env, "personal").problems;
    const dashboard = (statement: Statement, id: string) =>
      id.startsWith("DashboardApiFunctionServiceRoleDefaultPolicy") &&
      says(statement, "lgtmoose/person/*");
    const unconditionalDeny = (s: Statement, id: string) =>
      dashboard(s, id) && s.Effect === "Deny" && !("Condition" in s);
    // Dropping a condition from an Allow widens it.
    expect(
      after(
        (s, id) => dashboard(s, id) && says(s, "AWSPREVIOUS"),
        (s) => delete s.Condition,
      ),
    ).toEqual([
      expect.stringContaining('"secretsmanager:UpdateSecretVersionStage","Effect":"Allow"'),
    ]);
    // Adding one to a Deny narrows it.
    expect(
      after(unconditionalDeny, (s) => {
        s.Condition = { StringEquals: { "aws:PrincipalTag/team": "none" } };
      }),
    ).toEqual([expect.stringContaining('"Effect":"Deny"')]);
    // A principal on an identity's statement, as a resource policy would have.
    expect(
      after(unconditionalDeny, (s) => {
        s.Principal = "*";
      }),
    ).toEqual([expect.stringContaining('"Principal":"*"')]);
    // A person/* grant the broker has, copied onto the conversation Lambda's role.
    expect(
      after(
        (s, id) =>
          id.startsWith("ReviewBrokerFunctionServiceRoleDefaultPolicy") &&
          says(s, "lgtmoose/person/*", "PutSecretValue"),
        (s, copy) => {
          const conversation = statementsIn(copy).find(({ id }) =>
            id.startsWith("ConversationFunctionServiceRoleDefaultPolicy"),
          );
          const document = copy[conversation?.stack ?? ""]?.[conversation?.id ?? ""]?.Properties
            ?.PolicyDocument as { Statement: Statement[] };
          document.Statement.push(structuredClone(s));
        },
      ),
    ).toEqual([expect.stringContaining("Lgtmoose-Workflow/ConversationFunctionServiceRole {")]);
    // Who may assume a role: another account, or another role than the one expected.
    for (const principal of [
      "arn:aws:iam::123456789012:root",
      { "Fn::GetAtt": ["ConversationFunctionServiceRoleBBAB46E1", "Arn"] },
    ]) {
      expect(
        after(
          (s, id) => id.startsWith("ReviewPresignerRole") && "Principal" in s,
          (s) => {
            s.Principal = { AWS: principal };
          },
        ),
      ).toEqual([expect.stringContaining("Lgtmoose-Workflow/ReviewPresignerRole {")]);
    }
  });

  it("reads intrinsics apart from literals that look like them", () => {
    const env = envOf(CONFIGS.lean);
    const presigner = { "Fn::GetAtt": ["ReviewPresignerRole6E78C811", "Arn"] };
    const written = canonical(presigner, env);
    expect(written).toBe(ARN("ReviewPresignerRole"));
    // A literal can't hold the marks, and one that looks like the old form stays a literal.
    expect(canonical(written, env)).toBeUndefined();
    expect(canonical({ "Fn::Join": ["", [String(written)]] }, env)).toBeUndefined();
    for (const literal of [written, "${GetAtt:ReviewPresignerRole.Arn}"]) {
      const found = scan(
        changed(
          on,
          (s, id) =>
            id.startsWith("ReviewPresignFunctionServiceRoleDefaultPolicy") &&
            says(s, "ReviewPresignerRole"),
          (s) => {
            s.Resource = literal;
          },
        ),
        env,
      );
      expect(found.problems, literal).toHaveLength(1);
      expect(found.unused, literal).toHaveLength(1);
    }
  });

  it("fails when an allow-list entry goes unused", () => {
    const found = scan(
      changed(
        on,
        (s) => says(s, "github-webhook-secret"),
        (s) => {
          s.Effect = "Deny";
        },
      ),
      envOf(CONFIGS.lean),
    );
    expect(found.problems).toHaveLength(1);
    expect(found.unused).toEqual([
      expect.stringContaining("Lgtmoose-Api/GatewayFunctionServiceRole"),
    ]);
  });

  it("treats IAM, STS, wildcards and changing what runs as sensitive", () => {
    const reviewers = [
      "iam:PassRole",
      "iam:CreateAccessKey",
      "iam:GetRole",
      "sts:AssumeRoleWithWebIdentity",
      "cloudformation:CreateStack",
      "cloudformation:UpdateStack",
      "cloudformation:DeleteStack",
      "cloudformation:ExecuteChangeSet",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
      "ssm:SendCommand",
      "*",
      "*:*",
      "s3*:GetObject",
      "?am:GetRole",
      "lambda:Update*",
      "cloudformation:*",
      "ssm:Send*",
    ];
    for (const action of reviewers) expect(sensitive(action), action).toBe(true);
    for (const action of [
      "s3:GetObject",
      "sts:GetCallerIdentity",
      "lambda:InvokeFunction",
      "cloudformation:DescribeStacks",
      "ssm:GetParameter",
    ]) {
      expect(sensitive(action), action).toBe(false);
    }
    // One statement granting them all, on a role the allow-list knows, is caught.
    const env = envOf(CONFIGS.lean);
    const found = scan(
      changed(
        on,
        (s) => says(s, "github-webhook-secret"),
        (s) => {
          s.Action = reviewers;
          s.Resource = "*";
        },
      ),
      env,
    );
    expect(found.problems).toEqual([expect.stringContaining('"iam:PassRole"')]);
  });

  it("follows every role reference, custom resource and stack", () => {
    const env = { region: "us-east-1", account: ACCOUNT };
    const lambda = { Type: "AWS::Lambda::Function", Properties: {} };
    const iamRole = { Type: "AWS::IAM::Role", Properties: {} };
    const problems = (resources: Resources) =>
      scan({ extra: { lambda, iamRole, ...resources } }, env).problems;
    const literal = "arn:aws:iam::123456789012:role/admin";
    const imported = { "Fn::ImportValue": "SomeRoleArn" };
    // A reference to a role in the templates is fine.
    expect(
      problems({
        Fn: {
          Type: "AWS::Lambda::Function",
          Properties: { Role: { "Fn::GetAtt": ["iamRole", "Arn"] } },
        },
        Task: { Type: "AWS::ECS::TaskDefinition", Properties: { TaskRoleArn: { Ref: "iamRole" } } },
        Profile: { Type: "AWS::IAM::InstanceProfile", Properties: { Roles: [{ Ref: "iamRole" }] } },
        Custom: {
          Type: "Custom::Thing",
          Properties: { ServiceToken: { "Fn::GetAtt": ["lambda", "Arn"] } },
        },
      }),
    ).toEqual([]);
    for (const resource of [
      // A literal ARN, an import, or something that isn't a role.
      { Type: "AWS::Lambda::Function", Properties: { Role: literal } },
      { Type: "AWS::Lambda::Function", Properties: { Role: imported } },
      {
        Type: "AWS::ECS::TaskDefinition",
        Properties: { TaskRoleArn: { "Fn::GetAtt": ["lambda", "Arn"] } },
      },
      { Type: "AWS::ECS::TaskDefinition", Properties: { ExecutionRoleArn: literal } },
      { Type: "AWS::StepFunctions::StateMachine", Properties: { RoleArn: imported } },
      { Type: "AWS::Scheduler::Schedule", Properties: { Target: { RoleArn: literal } } },
      { Type: "AWS::CodeBuild::Project", Properties: { ServiceRole: literal } },
      { Type: "AWS::IAM::InstanceProfile", Properties: { Roles: ["admin"] } },
      // A policy attached to a role, user or group outside the templates.
      {
        Type: "AWS::IAM::Policy",
        Properties: { Roles: ["admin"], PolicyDocument: { Statement: [] } },
      },
      {
        Type: "AWS::IAM::Policy",
        Properties: { Users: [{ Ref: "iamRole" }], PolicyDocument: { Statement: [] } },
      },
      {
        Type: "AWS::IAM::RolePolicy",
        Properties: { RoleName: imported, PolicyDocument: { Statement: [] } },
      },
      // Grants it can't follow.
      {
        Type: "AWS::CloudFormation::Stack",
        Properties: { TemplateURL: "https://example.com/t.json" },
      },
      { Type: "AWS::IAM::UserToGroupAddition", Properties: { GroupName: "admins", Users: ["x"] } },
      { Type: "AWS::IAM::User", Properties: { Groups: ["admins"] } },
      // A custom resource handled by anything but a Lambda in the templates.
      { Type: "Custom::Thing", Properties: { ServiceToken: literal } },
      { Type: "Custom::Thing", Properties: { ServiceToken: imported } },
      { Type: "Custom::Thing", Properties: { ServiceToken: { Ref: "lambda" } } },
      {
        Type: "AWS::CloudFormation::CustomResource",
        Properties: { ServiceToken: { "Fn::GetAtt": ["iamRole", "Arn"] } },
      },
    ]) {
      expect(problems({ Odd: resource }), JSON.stringify(resource)).toHaveLength(1);
    }
    // A role CDK imports by ARN.
    const app = testApp();
    const stack = new Stack(app, "Extra", { env });
    new CfnFunction(stack, "Fn", {
      role: Role.fromRoleArn(stack, "Imported", `arn:aws:iam::${ACCOUNT}:role/admin`).roleArn,
      code: { zipFile: "exports.handler = () => {}" },
    });
    expect(scan(templatesOf(app), env).problems).toEqual([expect.stringContaining("role/admin")]);
  });

  it("finds a grant added to a real role, or in a stack buildApp doesn't return", () => {
    const config = parseDeployConfig({ ...base, region: "eu-west-1", verify });
    const granted = synth(config, (built, app) => {
      const role = built.workflow?.node.findAll().find((c): c is Role => c instanceof Role);
      if (role === undefined) throw new Error("no role in the workflow stack");
      // A grant on lgtmoose/*, with the account and region as text.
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
      const extra = new Stack(app, "Extra", { env: envOf(config) });
      new CfnPolicy(extra, "Grant", {
        policyName: "grant",
        policyDocument: {
          Statement: [{ Effect: "Allow", Action: "secretsmanager:*", Resource: "*" }],
        },
      });
    });
    const found = scan(granted, envOf(config));
    expect(found.problems).toHaveLength(2);
    expect(found.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Extra/Grant"),
        expect.stringContaining(`${secret("lgtmoose/*")}"`),
      ]),
    );
  });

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
    const config = parseDeployConfig({ ...base, verify });
    const verifyRuns = config.verify;
    if (verifyRuns === undefined) throw new Error("no verify");
    verifyRuns.repos = repos.map((repo) => `${repo}${"y".repeat(60)}`);
    expect(() => synth(config)).toThrow(
      /conversation Lambda's environment would be about \d+ bytes, past Lambda's 4096\. Largest: LGTMOOSE_VERIFY_RUNS \(\d+ bytes\).*\. Fewer or shorter verify\.repos and verify\.hosts, or fewer commandAliases, in lgtmoose\.config\.ts bring it under\./,
    );
  });

  it("names verify.repos and verify.hosts in that advice only when verify runs are on", () => {
    const config = parseDeployConfig(base);
    config.commandAliases = Array.from({ length: 120 }, (_, i) => `${"a".repeat(38)}${i}`);
    let message = "";
    try {
      synth(config);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(
      /Largest: LGTMOOSE_COMMAND_ALIASES \(\d+ bytes\).*\. Fewer commandAliases in lgtmoose\.config\.ts bring it under\./,
    );
    expect(message).not.toContain("verify.");
  });
});
