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
import { handoffContextCondition } from "./review-workflow.js";

/**
 * Verify runs (NIC-1319) in the stacks. Off, the default, the conversation Lambda has no policy.
 * On, it's the only change: the Lambda learns which repositories may ask, and no role anywhere
 * can read a verify environment. The runner's own access is NIC-1321's.
 */

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;
/** Every stack's template, by stack name. */
type Templates = Record<string, { Resources: Resources; Transform?: unknown }>;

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
      .stacksRecursively.map((stack) => [stack.stackName, stack.template as Templates[string]]),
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
  const fn = Object.values(templates["Lgtmoose-Workflow"]?.Resources ?? {}).find(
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
 * Actions that read or manage secrets, decrypt, change IAM or assume a role, or change or start
 * what runs, as globs. Any `*` or service wildcard counts too (`sensitive`).
 */
const SENSITIVE = [
  "secretsmanager:*",
  "iam:*",
  "sts:*",
  "kms:decrypt",
  "kms:reencrypt*",
  "kms:creategrant",
  "kms:generatedatakey*",
  "cloudformation:create*",
  "cloudformation:update*",
  "cloudformation:delete*",
  "cloudformation:execute*",
  "lambda:updatefunctioncode",
  "lambda:updatefunctionconfiguration",
  "ssm:sendcommand",
  "ecs:executecommand",
  "ecs:runtask",
];
/** The one exempt action: it only says who the caller is. */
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

/**
 * The types whose policies are read: the properties holding documents, and for a policy, the
 * one naming the roles it's attached to.
 */
const SCANNED: Record<string, { documents: string[]; roles?: string }> = {
  "AWS::IAM::Role": { documents: ["AssumeRolePolicyDocument", "Policies"] },
  "AWS::IAM::Policy": { documents: ["PolicyDocument"], roles: "Roles" },
};
/**
 * Every other type the templates may hold, by why it grants no identity anything. A type in
 * neither list fails, and every type's role and instance-profile references are checked.
 */
const GRANTS_NOTHING: Record<string, string[]> = {
  "No IAM in its properties.": [
    "AWS::ApiGatewayV2::Api",
    "AWS::ApiGatewayV2::Integration",
    "AWS::ApiGatewayV2::Route",
    "AWS::ApiGatewayV2::Stage",
    "AWS::CloudFront::Distribution",
    "AWS::CloudFront::OriginAccessControl",
    "AWS::CloudFront::ResponseHeadersPolicy",
    "AWS::CloudWatch::Alarm",
    "AWS::EC2::EIP",
    "AWS::EC2::InternetGateway",
    "AWS::EC2::NatGateway",
    "AWS::EC2::Route",
    "AWS::EC2::RouteTable",
    "AWS::EC2::SecurityGroup",
    "AWS::EC2::SecurityGroupEgress",
    "AWS::EC2::SecurityGroupIngress",
    "AWS::EC2::Subnet",
    "AWS::EC2::SubnetRouteTableAssociation",
    "AWS::EC2::VPC",
    "AWS::EC2::VPCEndpoint",
    "AWS::EC2::VPCGatewayAttachment",
    "AWS::ECS::Cluster",
    "AWS::ECS::Service",
    "AWS::Lambda::EventSourceMapping",
    "AWS::Lambda::LayerVersion",
    "AWS::Logs::LogGroup",
    "AWS::Logs::MetricFilter",
    "AWS::RDS::DBInstance",
    "AWS::RDS::DBParameterGroup",
    "AWS::RDS::DBSubnetGroup",
    "AWS::S3::Bucket",
    "AWS::SQS::Queue",
    "AWS::SSM::Parameter",
    "AWS::SecretsManager::Secret",
    "AWS::SecretsManager::SecretTargetAttachment",
    "AWS::ServiceDiscovery::PrivateDnsNamespace",
    "AWS::ServiceDiscovery::Service",
  ],
  // Not read: its own resource only (docs/verify.md, Security).
  "A policy on one bucket, queue, key or function.": [
    "AWS::S3::BucketPolicy",
    "AWS::SQS::QueuePolicy",
    "AWS::KMS::Key",
    "AWS::Lambda::Permission",
  ],
  "Runs as a role or instance profile in the templates, whose policies are read.": [
    "AWS::EC2::Instance",
    "AWS::ECS::TaskDefinition",
    "AWS::IAM::InstanceProfile",
    "AWS::Lambda::Function",
    "AWS::Scheduler::Schedule",
    "AWS::StepFunctions::StateMachine",
  ],
  "A custom resource, whose handler must be a Lambda in the templates.": [
    "AWS::CloudFormation::CustomResource",
    "Custom::AWS",
    "Custom::CDKBucketDeployment",
    "Custom::LogRetention",
    "Custom::S3AutoDeleteObjects",
  ],
};
const KNOWN_TYPES = new Set([...Object.keys(SCANNED), ...Object.values(GRANTS_NOTHING).flat()]);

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

/** Whether a value is one intrinsic function or `Ref`, not a plain object. */
const isIntrinsic = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  /^(Ref|Fn::.*)$/.test(Object.keys(value)[0] ?? "");

/**
 * A value as plain text, from only the forms CDK writes: text, `Ref`, `Fn::GetAtt`,
 * `Fn::ImportValue`, `Fn::Sub` of pseudo parameters, `Fn::Join` and `Fn::Select` of
 * `Fn::Split`. Anything else is undefined: unrecognised. The stack's region and account, as text
 * in an ARN, read as pseudo parameters.
 */
function canonical(value: unknown, env: Env): string | undefined {
  return marked(value)
    ?.replaceAll(`:${env.region}:`, `:${PSEUDO["AWS::Region"]}:`)
    .replaceAll(`:${env.account}:`, `:${PSEUDO["AWS::AccountId"]}:`);
}

/** `canonical` before the region and account are written as pseudo parameters. */
function marked(value: unknown): string | undefined {
  if (typeof value === "string") return LITERAL.test(value) ? value : undefined;
  if (!isIntrinsic(value)) return undefined;
  if (typeof value.Ref === "string") {
    return PSEUDO[value.Ref] ?? intrinsic(`Ref:${unhashed(value.Ref)}`);
  }
  const att = value["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att.every((part) => typeof part === "string")) {
    return intrinsic(`GetAtt:${unhashed(String(att[0]))}.${String(att[1])}`);
  }
  const imported = value["Fn::ImportValue"];
  if (typeof imported === "string") return intrinsic(`Import:${unhashed(imported)}`);
  const sub = value["Fn::Sub"];
  if (typeof sub === "string" && LITERAL.test(sub)) {
    // Only pseudo parameters: a `${Resource}` or `${Variable}` isn't something this reads.
    const names = [...sub.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1] ?? "");
    if (!names.every((name) => PSEUDO[name] !== undefined)) return undefined;
    return sub.replace(/\$\{([^}]*)\}/g, (_, name: string) => PSEUDO[name] ?? "");
  }
  const join = value["Fn::Join"];
  if (Array.isArray(join) && join[0] === "" && Array.isArray(join[1])) {
    const parts = (join[1] as unknown[]).map(marked);
    return parts.some((part) => part === undefined) ? undefined : parts.join("");
  }
  // An ARN's part, as CDK takes a task definition's family from its ARN.
  const [index, list] = (value["Fn::Select"] ?? []) as unknown[];
  const [delimiter, whole] = ((list as Record<string, unknown> | undefined)?.["Fn::Split"] ??
    []) as unknown[];
  const inner = marked(whole);
  if (typeof index === "number" && typeof delimiter === "string" && inner !== undefined) {
    return intrinsic(`Select:${index}:Split:${delimiter}:${inner}`);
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
  if (value === null || typeof value !== "object" || isIntrinsic(value)) return leaf(value);
  const entries = Object.keys(value)
    .sort()
    .map((key) => [key, normal((value as Record<string, unknown>)[key], leaf)]);
  return entries.some(([, inner]) => inner === undefined) ? undefined : Object.fromEntries(entries);
}

/**
 * The allow-list's key for a statement: who holds it (the role it's in or attached to, by stack
 * and logical ID), then the whole statement but its Sid.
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
  if (!isIntrinsic(value)) return undefined;
  const att = value["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att[1] === "Arn") return String(att[0]);
  return typeof value.Ref === "string" ? value.Ref : undefined;
}

/**
 * Every role or instance profile a resource names, with the type it must be: values under a key
 * like `Role`, `RoleArn`, `TaskRoleArn`, `Roles` or `IamInstanceProfile` (its `Arn` or `Name`
 * too), at any depth. A Lambda's environment variable names aren't keys of this kind.
 */
function references(value: unknown): [unknown, string][] {
  if (Array.isArray(value)) return value.flatMap(references);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]): [unknown, string][] => {
    if (key === "Variables") return [];
    if (/roles?(arn)?$/i.test(key)) return listed(inner).map((role) => [role, "AWS::IAM::Role"]);
    if (/^iaminstanceprofile$/i.test(key)) {
      const profiles =
        isIntrinsic(inner) || typeof inner !== "object" ? [inner] : Object.values(inner ?? {});
      return profiles.map((profile) => [profile, "AWS::IAM::InstanceProfile"]);
    }
    return references(inner);
  });
}

interface Scan {
  problems: string[];
  /** Allow-list entries for this config shape that no statement matched. */
  unused: string[];
}

/**
 * Every problem in the templates' IAM, failing closed:
 * - a resource type that isn't in `SCANNED` or `GRANTS_NOTHING`, or a template `Transform`;
 * - a sensitive statement (`sensitive`, or any `NotAction`) that isn't on the shape's
 *   allow-list exactly, held where the allow-list says;
 * - a role or instance profile that isn't one in the templates (a literal ARN, an import);
 * - a policy attached to anything but roles in the templates;
 * - a custom resource whose handler isn't a Lambda in the templates;
 * - anything it doesn't recognise, and a managed policy outside its allow-list.
 */
function scan(templates: Templates, env: Env, shape: Shape = "lean"): Scan {
  const expected = expectedFor(shape);
  const used = new Set<string>();
  const problems: string[] = [];
  for (const [stack, { Resources: resources, Transform }] of Object.entries(templates)) {
    if (Transform !== undefined) problems.push(`${stack}: a Transform, which changes the template`);
    for (const [id, resource] of Object.entries(resources)) {
      const problem = (text: string) => problems.push(`${stack}/${id} (${resource.Type}): ${text}`);
      const props = resource.Properties ?? {};
      if (!KNOWN_TYPES.has(resource.Type)) problem("a type the scan doesn't know");
      for (const [reference, type] of references(props)) {
        if (resources[target(reference) ?? ""]?.Type !== type) {
          problem(`not a ${type} in the templates: ${JSON.stringify(reference)}`);
        }
      }
      if (resource.Type.startsWith("Custom::") || resource.Type.endsWith("::CustomResource")) {
        const token: unknown = props.ServiceToken;
        const handler = "Fn::GetAtt" in Object(token) ? target(token) : undefined;
        if (resources[handler ?? ""]?.Type !== "AWS::Lambda::Function") {
          problem("a custom resource whose handler isn't a Lambda in the templates");
        }
      }
      const scanned = SCANNED[resource.Type];
      if (scanned === undefined) continue;
      if ("Users" in props || "Groups" in props) problem("attached to users or groups");
      // A role holds its own statements, a policy those of each role it's attached to.
      const attached = scanned.roles === undefined ? [] : listed(props[scanned.roles]).map(target);
      // Attached to nothing, a policy grants nothing; it's still held to the allow-list, as itself.
      const holders = attached.length === 0 ? [id] : attached;
      const documents = scanned.documents.flatMap((key) =>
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
          for (const holder of holders) {
            const found = statementProblem(
              `${stack}/${unhashed(holder ?? "")}`,
              statement,
              env,
              expected,
              used,
            );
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
  // Trust in AWS services alone (a role's own trust policy) lets no identity in.
  const principal = statement.Principal as Record<string, unknown> | undefined;
  const services = principal !== undefined && Object.keys(principal).join() === "Service";
  // NotAction covers every other action, so it's as wide as `*`.
  const wide = statement.NotAction !== undefined || (actions as string[]).some(sensitive);
  if (!wide || (services && statement.Effect === "Allow")) return undefined;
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
/** A role as the allow-list holds it: stack and logical ID, without the hash. */
const role = (path: string) => `Lgtmoose-${path}`;
const grant = (Effect: string, Action: unknown, Resource: unknown, Condition?: unknown) => ({
  Effect,
  Action,
  Resource,
  ...(Condition === undefined ? {} : { Condition }),
});
const DASHBOARD = role("Dashboard/DashboardApiFunctionServiceRole");
const CONTROL = role("Workflow/ControlTaskTaskRole");
const RECONCILE = role("Workflow/ReconcileFunctionServiceRole");
const PRESIGN = role("Workflow/ReviewPresignFunctionServiceRole");
const STATE_MACHINE = role("Workflow/ReviewStateMachineRole");
const SANDBOX = role("Workflow/PersonalSandboxclaudeTaskTaskRole");
const ARN = (path: string) => intrinsic(`GetAtt:${path}.Arn`);
/** Any revision of a task definition, as CDK takes its family from the definition's ARN. */
function family(task: string): string | undefined {
  const part = (index: number) => ({
    "Fn::Select": [index, { "Fn::Split": [":", { Ref: task }] }],
  });
  const name = (index: number) => ({ "Fn::Select": [index, { "Fn::Split": ["/", part(5)] }] });
  const parts = ["arn:", part(1), ":", part(2), ":", part(3), ":", part(4), ":"];
  return marked({ "Fn::Join": ["", [...parts, name(0), "/", name(1), ":*"]] });
}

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
  // The one role trusted by another role rather than a service.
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
  // The tasks the review state machine starts and their roles, and the presigner the broker
  // assumes.
  ...[
    { shapes: ALL, task: "ControlTask" },
    { shapes: SHARED, task: "SandboxclaudeTask" },
    { shapes: PERSONAL, task: "PersonalSandboxclaudeTask" },
    { shapes: PERSONAL, task: "SandboxbedrockTask" },
  ].flatMap(({ shapes, task }) => [
    {
      shapes,
      holders: [STATE_MACHINE],
      statement: grant("Allow", "iam:PassRole", [
        ARN(`${task}ExecutionRole`),
        ARN(`${task}TaskRole`),
      ]),
    },
    { shapes, holders: [STATE_MACHINE], statement: grant("Allow", "ecs:RunTask", family(task)) },
  ]),
  // A personal sandbox opens its own handoffs only (review-workflow.ts).
  {
    shapes: PERSONAL,
    holders: [SANDBOX],
    statement: grant(
      "Allow",
      "kms:Decrypt",
      ARN("PersonalHandoffKey"),
      handoffContextCondition("claude"),
    ),
  },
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

/** One hand-built template. */
const template = (resources: Resources, stack = "Lgtmoose-Workflow"): Templates => ({
  [stack]: { Resources: resources },
});

/** Every statement in a template's IAM documents, trust documents too, to change in place. */
function statementsIn(templates: Templates): { stack: string; id: string; statement: Statement }[] {
  return Object.entries(templates).flatMap(([stack, { Resources: resources }]) =>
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

const get = "secretsmanager:GetSecretValue";
const literalRole = "arn:aws:iam::123456789012:role/admin";
const imported = { "Fn::ImportValue": "SomeRoleArn" };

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
    // Every type is known, every sensitive statement is on the allow-list, every entry is used.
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

  it("fails closed on a statement it doesn't expect or recognise", () => {
    const env = { region: "us-east-1", account: ACCOUNT };
    const arn = (name: string) => ({
      "Fn::Join": [
        "",
        [
          "arn:",
          { Ref: "AWS::Partition" },
          ":secretsmanager:us-east-1:",
          ACCOUNT,
          `:secret:${name}`,
        ],
      ],
    });
    // A policy on the conversation Lambda's role, which the allow-list names.
    const role = "ConversationFunctionServiceRoleBBAB46E1";
    const problems = (statement: unknown) =>
      scan(
        template({
          [role]: { Type: "AWS::IAM::Role", Properties: {} },
          Grant: {
            Type: "AWS::IAM::Policy",
            Properties: { Roles: [{ Ref: role }], PolicyDocument: { Statement: [statement] } },
          },
        }),
        env,
      ).problems;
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
      { Effect: "Allow", Action: "*", Resource: arn("lgtmoose/github-app-??????") },
      { Effect: "Allow", Action: "secretsmanager:*", Resource: arn("lgtmoose/github-app-??????") },
      { ...expected, Action: [get] },
      // Anything else in the statement: a condition, a principal.
      { ...expected, Condition: { Bool: { "aws:ViaAWSService": "true" } } },
      { ...expected, Principal: "*" },
      // Escalation, decryption and starting tasks.
      { Effect: "Allow", Action: "secretsmanager:PutResourcePolicy", Resource: "*" },
      { Effect: "Allow", Action: "iam:PutRolePolicy", Resource: "*" },
      { Effect: "Allow", Action: "sts:AssumeRole", Resource: "*" },
      { Effect: "Allow", Action: "kms:Decrypt", Resource: "*" },
      { Effect: "Allow", Action: "ecs:RunTask", Resource: "*" },
      // NotResource or NotAction, whatever they say.
      { Effect: "Allow", Action: get, NotResource: { Ref: "AWS::AccountId" } },
      { Effect: "Allow", Action: get, NotResource: "*" },
      { Effect: "Allow", NotAction: "s3:*", Resource: "*" },
      // Intrinsics it doesn't recognise, in Action, Resource or Effect, and parameters.
      { Effect: "Allow", Action: { "Fn::If": ["C", get, "s3:GetObject"] }, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { "Fn::If": ["C", arn("a"), arn("b")] } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Sub": "arn:aws:secretsmanager:${Name}" } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Select": [0, [arn("a"), arn("b")]] } },
      { Effect: { "Fn::If": ["C", "Allow", "Deny"] }, Action: get, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { Ref: "SecretArnParameter" } },
      { "Fn::If": ["C", { Effect: "Allow", Action: get, Resource: "*" }, {}] },
    ]) {
      expect(problems(statement), JSON.stringify(statement)).toHaveLength(1);
    }
    expect(problems({ Effect: "Allow", NotAction: "s3:*", Resource: "*" })).toEqual([
      expect.stringContaining(
        'not on the allow-list: Lgtmoose-Workflow/ConversationFunctionServiceRole {"Effect":"Allow","NotAction":"s3:*"',
      ),
    ]);
    // A role's own policies and managed policies: one it can't read, or outside the allow-list.
    const roleWith = (props: Record<string, unknown>) =>
      scan(template({ Holder: { Type: "AWS::IAM::Role", Properties: props } }), env).problems;
    const statement = { Effect: "Allow", Action: get, Resource: "*" };
    expect(roleWith({ Policies: [{ PolicyDocument: { Statement: [statement] } }] })).toHaveLength(
      1,
    );
    expect(roleWith({ Policies: { "Fn::If": ["C", [], []] } })).toHaveLength(1);
    const aws = (name: string) => ({
      "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:iam::aws:policy/${name}`]],
    });
    for (const arn of [
      aws("SecretsManagerReadWrite"),
      aws("AdministratorAccess"),
      aws("ReadOnlyAccess"),
      { Ref: "SomeManagedPolicy" },
    ]) {
      expect(roleWith({ ManagedPolicyArns: [arn] }), JSON.stringify(arn)).toHaveLength(1);
    }
    expect(
      roleWith({ ManagedPolicyArns: [aws("service-role/AWSLambdaBasicExecutionRole")] }),
    ).toEqual([]);
  });

  it("fails on a type it doesn't know, and on a Transform", () => {
    const env = { region: "us-east-1", account: ACCOUNT };
    const statement = { Effect: "Allow", Principal: "*", Action: get, Resource: "*" };
    for (const [type, props] of [
      ["AWS::IAM::User", {}],
      ["AWS::IAM::Group", {}],
      ["AWS::IAM::ManagedPolicy", { PolicyDocument: { Statement: [] } }],
      ["AWS::IAM::RolePolicy", { PolicyDocument: { Statement: [] } }],
      ["AWS::IAM::UserToGroupAddition", { GroupName: "admins", Users: ["x"] }],
      ["AWS::SecretsManager::ResourcePolicy", { ResourcePolicy: { Statement: [statement] } }],
      ["AWS::CloudFormation::Stack", { TemplateURL: "https://example.com/t.json" }],
      ["AWS::CloudFormation::StackSet", { StackSetName: "x" }],
      ["AWS::ServiceCatalog::CloudFormationProvisionedProduct", { ProductName: "x" }],
      ["AWS::OpenSearchService::Domain", { AccessPolicies: {} }],
    ] as const) {
      expect(scan(template({ Odd: { Type: type, Properties: props } }), env).problems).toEqual([
        expect.stringContaining("a type the scan doesn't know"),
      ]);
    }
    // Its role references are still followed.
    const firehose = { Type: "AWS::KinesisFirehose::DeliveryStream", Properties: {} };
    const stream = { S3DestinationConfiguration: { RoleARN: literalRole } };
    expect(scan(template({ Odd: { ...firehose, Properties: stream } }), env).problems).toEqual([
      expect.stringContaining("a type the scan doesn't know"),
      expect.stringContaining("not a AWS::IAM::Role in the templates"),
    ]);
    const launch = { LaunchTemplateData: { IamInstanceProfile: { Arn: literalRole } } };
    expect(
      scan(template({ Odd: { Type: "AWS::EC2::LaunchTemplate", Properties: launch } }), env)
        .problems,
    ).toEqual([
      expect.stringContaining("a type the scan doesn't know"),
      expect.stringContaining("not a AWS::IAM::InstanceProfile in the templates"),
    ]);
    const transformed = { Extra: { Resources: {}, Transform: "AWS::Serverless-2016-10-31" } };
    expect(scan(transformed, env).problems).toEqual([expect.stringContaining("a Transform")]);
  });

  it("follows every role and instance profile reference, and custom resource handler", () => {
    const env = { region: "us-east-1", account: ACCOUNT };
    const lambda = { Type: "AWS::Lambda::Function", Properties: {} };
    const iamRole = { Type: "AWS::IAM::Role", Properties: {} };
    const profile = {
      Type: "AWS::IAM::InstanceProfile",
      Properties: { Roles: [{ Ref: "iamRole" }] },
    };
    const problems = (resources: Resources) =>
      scan(template({ lambda, iamRole, profile, ...resources }), env).problems;
    // References to a role or profile in the templates are fine.
    expect(
      problems({
        Fn: {
          Type: "AWS::Lambda::Function",
          Properties: { Role: { "Fn::GetAtt": ["iamRole", "Arn"] } },
        },
        Task: { Type: "AWS::ECS::TaskDefinition", Properties: { TaskRoleArn: { Ref: "iamRole" } } },
        Instance: {
          Type: "AWS::EC2::Instance",
          Properties: { IamInstanceProfile: { Ref: "profile" } },
        },
        Custom: {
          Type: "AWS::CloudFormation::CustomResource",
          Properties: { ServiceToken: { "Fn::GetAtt": ["lambda", "Arn"] } },
        },
      }),
    ).toEqual([]);
    for (const resource of [
      // A literal ARN, an import, or something that isn't a role.
      { Type: "AWS::Lambda::Function", Properties: { Role: literalRole } },
      { Type: "AWS::Lambda::Function", Properties: { Role: imported } },
      {
        Type: "AWS::ECS::TaskDefinition",
        Properties: { TaskRoleArn: { "Fn::GetAtt": ["lambda", "Arn"] } },
      },
      { Type: "AWS::ECS::TaskDefinition", Properties: { ExecutionRoleArn: literalRole } },
      { Type: "AWS::StepFunctions::StateMachine", Properties: { RoleArn: imported } },
      { Type: "AWS::Scheduler::Schedule", Properties: { Target: { RoleArn: literalRole } } },
      { Type: "AWS::IAM::InstanceProfile", Properties: { Roles: ["admin"] } },
      { Type: "AWS::EC2::Instance", Properties: { IamInstanceProfile: "outside-profile" } },
      { Type: "AWS::EC2::Instance", Properties: { IamInstanceProfile: { Ref: "iamRole" } } },
      // A policy attached to anything but roles in the templates.
      {
        Type: "AWS::IAM::Policy",
        Properties: { Roles: ["admin"], PolicyDocument: { Statement: [] } },
      },
      { Type: "AWS::IAM::Policy", Properties: { Users: ["x"], PolicyDocument: { Statement: [] } } },
      // A custom resource handled by anything but a Lambda in the templates.
      { Type: "Custom::AWS", Properties: { ServiceToken: literalRole } },
      { Type: "Custom::AWS", Properties: { ServiceToken: { Ref: "lambda" } } },
      {
        Type: "AWS::CloudFormation::CustomResource",
        Properties: { ServiceToken: { "Fn::GetAtt": ["iamRole", "Arn"] } },
      },
    ]) {
      expect(problems({ Odd: resource }), JSON.stringify(resource)).toHaveLength(1);
    }
    // The NAT instance given a profile from outside the templates.
    const nat = structuredClone(on);
    const instance = Object.values(nat["Lgtmoose-Network"]?.Resources ?? {}).find(
      (resource) => resource.Type === "AWS::EC2::Instance",
    );
    if (instance?.Properties === undefined) throw new Error("no NAT instance");
    instance.Properties.IamInstanceProfile = "outside-profile";
    expect(scan(nat, envOf(CONFIGS.lean)).problems).toEqual([
      expect.stringContaining(
        'not a AWS::IAM::InstanceProfile in the templates: "outside-profile"',
      ),
    ]);
    // A role CDK imports by ARN.
    const app = testApp();
    const stack = new Stack(app, "Extra", { env });
    new CfnFunction(stack, "Fn", {
      role: Role.fromRoleArn(stack, "Imported", `arn:aws:iam::${ACCOUNT}:role/admin`).roleArn,
      code: { zipFile: "exports.handler = () => {}" },
    });
    expect(scan(templatesOf(app), env).problems).toEqual([expect.stringContaining("role/admin")]);
  });

  it("lets AWS services assume roles, and holds any other trust to the allow-list", () => {
    const env = { region: "us-east-1", account: ACCOUNT };
    const trusting = (Principal: unknown) =>
      scan(
        template({
          NewFunction: {
            Type: "AWS::Lambda::Function",
            Properties: { Role: { "Fn::GetAtt": ["NewRole", "Arn"] } },
          },
          NewRole: {
            Type: "AWS::IAM::Role",
            Properties: {
              AssumeRolePolicyDocument: {
                Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal }],
              },
            },
          },
        }),
        env,
      ).problems;
    expect(trusting({ Service: "lambda.amazonaws.com" })).toEqual([]);
    for (const principal of [
      { AWS: `arn:aws:iam::${ACCOUNT}:root` },
      { AWS: "*" },
      "*",
      { Federated: "cognito-identity.amazonaws.com" },
      { Service: "lambda.amazonaws.com", AWS: "arn:aws:iam::123456789012:root" },
    ]) {
      expect(trusting(principal), JSON.stringify(principal)).toEqual([
        expect.stringContaining("not on the allow-list: Lgtmoose-Workflow/NewRole"),
      ]);
    }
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
    // Dropping a condition from an Allow widens it: a person's grant, the sandbox's decrypt.
    expect(
      after(
        (s, id) => dashboard(s, id) && says(s, "AWSPREVIOUS"),
        (s) => delete s.Condition,
      ),
    ).toEqual([
      expect.stringContaining('"secretsmanager:UpdateSecretVersionStage","Effect":"Allow"'),
    ]);
    expect(
      after(
        (s) => says(s, "kms:Decrypt"),
        (s) => delete s.Condition,
      ),
    ).toEqual([
      expect.stringContaining(
        'Lgtmoose-Workflow/PersonalSandboxclaudeTaskTaskRole {"Action":"kms:Decrypt"',
      ),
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
          const document = copy[conversation?.stack ?? ""]?.Resources[conversation?.id ?? ""]
            ?.Properties?.PolicyDocument as { Statement: Statement[] };
          document.Statement.push(structuredClone(s));
        },
      ),
    ).toEqual([expect.stringContaining("Lgtmoose-Workflow/ConversationFunctionServiceRole {")]);
    // Who may assume the presigner: another account, or another role than the one expected.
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
    const written = canonical({ "Fn::GetAtt": ["ReviewPresignerRole6E78C811", "Arn"] }, env);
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

  it("treats IAM, STS, decryption, wildcards and changing or starting what runs as sensitive", () => {
    const reviewers = [
      "iam:PassRole",
      "iam:CreateAccessKey",
      "iam:GetRole",
      "sts:AssumeRoleWithWebIdentity",
      "kms:Decrypt",
      "kms:ReEncryptFrom",
      "kms:CreateGrant",
      "kms:GenerateDataKeyWithoutPlaintext",
      "cloudformation:CreateStack",
      "cloudformation:UpdateStack",
      "cloudformation:DeleteStack",
      "cloudformation:ExecuteChangeSet",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
      "ssm:SendCommand",
      "ecs:ExecuteCommand",
      "ecs:RunTask",
      "*",
      "s3*:GetObject",
      "?am:GetRole",
      "lambda:Update*",
      "kms:*",
    ];
    for (const action of reviewers) expect(sensitive(action), action).toBe(true);
    for (const action of [
      "s3:GetObject",
      "sts:GetCallerIdentity",
      "kms:Encrypt",
      "ecs:DescribeTasks",
      "cloudformation:DescribeStacks",
    ]) {
      expect(sensitive(action), action).toBe(false);
    }
    // One statement granting them all, on a role the allow-list knows, is caught.
    const found = scan(
      changed(
        on,
        (s) => says(s, "github-webhook-secret"),
        (s) => {
          s.Action = reviewers;
          s.Resource = "*";
        },
      ),
      envOf(CONFIGS.lean),
    );
    expect(found.problems).toEqual([expect.stringContaining('"iam:PassRole"')]);
  });

  it("finds a grant added to a real role, or in a stack buildApp doesn't return", () => {
    const config = parseDeployConfig({ ...base, region: "eu-west-1", verify });
    const granted = synth(config, (built, app) => {
      const role = built.workflow?.node.findAll().find((c): c is Role => c instanceof Role);
      if (role === undefined) throw new Error("no role in the workflow stack");
      // A grant on lgtmoose/*, with the account and region as text.
      role.addToPrincipalPolicy(
        new PolicyStatement({
          actions: [get],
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
