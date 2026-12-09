import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
/** Where a stack's ARNs put the region and account as text. */
interface Env {
  region: string;
  account: string;
}
/** Every stack's template, by stack name, with the environment the stack is synthesized for. */
type Templates = Record<
  string,
  {
    Resources: Resources;
    Transform?: unknown;
    Outputs?: Record<string, { Value?: unknown; Export?: { Name?: unknown } }>;
    env?: Env;
  }
>;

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

/**
 * Every stack the app synthesizes, nested assemblies too: not only the ones `buildApp` returns.
 * Each keeps its own region and account, which its ARNs may hold as text.
 */
function templatesOf(app: App): Templates {
  return Object.fromEntries(
    app.synth().stacksRecursively.map((stack) => {
      const { region, account } = stack.environment;
      return [
        stack.stackName,
        { ...(stack.template as Templates[string]), env: { region, account } },
      ];
    }),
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

/**
 * The identity types: the properties holding the documents whose statements their roles hold,
 * and for a policy, the one naming the roles it's attached to. Every other property, of these
 * and of any other type, is walked like any resource's.
 */
const SCANNED: Record<string, { documents: string[]; roles?: string }> = {
  "AWS::IAM::Role": { documents: ["AssumeRolePolicyDocument", "Policies"] },
  "AWS::IAM::Policy": { documents: ["PolicyDocument"], roles: "Roles" },
};
/**
 * Every other type the templates may hold, by what its IAM is. A type in neither list fails.
 * Whatever the type, every property is walked, and anything IAM-like goes in the snapshot.
 */
const OTHER_TYPES: Record<string, string[]> = {
  "Nothing IAM-like in its properties but what the walk finds.": [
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
    "AWS::EC2::VPCGatewayAttachment",
    "AWS::ECS::Cluster",
    "AWS::ECS::Service",
    "AWS::Lambda::EventSourceMapping",
    "AWS::Lambda::LayerVersion",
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
  "A policy on its own resource, in the snapshot with the resource as its holder.": [
    "AWS::EC2::VPCEndpoint",
    "AWS::KMS::Key",
    "AWS::Lambda::Permission",
    "AWS::Logs::LogGroup",
    "AWS::S3::BucketPolicy",
    "AWS::SQS::QueuePolicy",
  ],
  "Runs as a role or instance profile in the templates: a binding in the snapshot.": [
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
const KNOWN_TYPES = new Set([...Object.keys(SCANNED), ...Object.values(OTHER_TYPES).flat()]);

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
 * `Fn::Split`. Anything else is undefined: unrecognised. The stack's own region and account, as
 * text, read as pseudo parameters, so one snapshot fits any region.
 */
function canonical(value: unknown, env: Env | undefined): string | undefined {
  let text = marked(value);
  if (env !== undefined && /^\d{12}$/.test(env.account)) {
    text = text?.replaceAll(env.account, PSEUDO["AWS::AccountId"] ?? "");
  }
  if (env !== undefined && /^[a-z]{2}(-[a-z]+)+-\d$/.test(env.region)) {
    text = text?.replaceAll(env.region, PSEUDO["AWS::Region"] ?? "");
  }
  return text;
}

/** `canonical` before the region and account are written as pseudo parameters. */
function marked(value: unknown): string | undefined {
  if (typeof value === "string") return LITERAL.test(value) ? value : undefined;
  if (!isIntrinsic(value)) return undefined;
  if (typeof value.Ref === "string") {
    return PSEUDO[value.Ref] ?? intrinsic(`Ref:${value.Ref}`);
  }
  const att = value["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att.every((part) => typeof part === "string")) {
    return intrinsic(`GetAtt:${String(att[0])}.${String(att[1])}`);
  }
  const imported = value["Fn::ImportValue"];
  if (typeof imported === "string") return intrinsic(`Import:${imported}`);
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
 * A statement's line in the snapshot: who holds it (the role it's in or attached to, by stack and
 * full logical ID), then the whole statement but its Sid.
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

/** A key naming a role, whose value must be a role in the templates. */
const ROLE_KEY = /(roles?|credentials)(arn|name)?$/i;
/** A key whose value may grant, bind or bound access: it goes in the snapshot. */
const IAM_KEY = /polic|role|principal|boundary|permission/i;

/** What a resource's properties say about IAM, by property path. */
interface Walked {
  /** Roles and instance profiles named, with the type each must be. */
  references: { path: string; value: unknown; type: string }[];
  /** Every other IAM-like value, whole. */
  values: { path: string; value: unknown }[];
}

/**
 * Every IAM-like value in a resource's properties, at any depth, but the paths `skip` names:
 * - under a key like `Role`, `RoleArn`, `Roles`, `CredentialsArn` or `DomainIAMRoleName`, a role;
 * - under `IamInstanceProfile` (its `Arn` or `Name` too), an instance profile;
 * - under any other key `IAM_KEY` matches, the value, whole;
 * - an object with a principal, whole: its action, source and condition with it.
 */
function walk(value: unknown, skip: (path: string) => boolean, path = "", found?: Walked): Walked {
  const into = found ?? { references: [], values: [] };
  if (Array.isArray(value)) {
    value.forEach((item, i) => walk(item, skip, `${path}[${i}]`, into));
    return into;
  }
  if (value === null || typeof value !== "object" || isIntrinsic(value)) return into;
  const entries = Object.entries(value);
  if (entries.some(([key]) => /principal/i.test(key))) {
    into.values.push({ path: path === "" ? "Properties" : path, value });
    return into;
  }
  for (const [key, inner] of entries) {
    const at = path === "" ? key : `${path}.${key}`;
    if (skip(at)) continue;
    if (ROLE_KEY.test(key)) {
      for (const role of listed(inner)) {
        into.references.push({ path: at, value: role, type: "AWS::IAM::Role" });
      }
    } else if (/^iaminstanceprofile$/i.test(key)) {
      const profiles =
        isIntrinsic(inner) || typeof inner !== "object" ? [inner] : Object.values(inner ?? {});
      for (const profile of profiles) {
        into.references.push({ path: at, value: profile, type: "AWS::IAM::InstanceProfile" });
      }
    } else if (IAM_KEY.test(key)) {
      into.values.push({ path: at, value: inner });
    } else {
      walk(inner, skip, at, into);
    }
  }
  return into;
}

/** Every `Fn::ImportValue` in a value, at any depth. */
function imports(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(imports);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "Fn::ImportValue" ? [inner] : imports(inner),
  );
}

/**
 * A value as the texts it can put in a template, at any depth: each `Fn::Join` joined with its
 * delimiter, each `Fn::Sub` with its variables, and each `Fn::Select` of a list or a split
 * picked, with any other intrinsic as a placeholder.
 */
function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(texts);
  if (value === null || typeof value !== "object") return [];
  const inner = Object.values(value).flatMap(texts);
  return isIntrinsic(value) ? [flat(value), ...inner] : inner;
}

/** One value as text, as `texts` reads an intrinsic. */
function flat(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isIntrinsic(value)) return intrinsic("?");
  const join = value["Fn::Join"];
  if (Array.isArray(join) && typeof join[0] === "string" && Array.isArray(join[1])) {
    return (join[1] as unknown[]).map(flat).join(join[0]);
  }
  const sub: unknown = value["Fn::Sub"];
  const [body, variables] = (Array.isArray(sub) ? sub : [sub, {}]) as [unknown, unknown];
  if (typeof body === "string") {
    const named = (variables ?? {}) as Record<string, unknown>;
    return body.replace(/\$\{([^}]*)\}/g, (_, name: string) =>
      name in named ? flat(named[name]) : intrinsic("?"),
    );
  }
  const [index, list] = (Array.isArray(value["Fn::Select"]) ? value["Fn::Select"] : []) as [
    unknown,
    unknown,
  ];
  return picked(list)[Number(index)] ?? intrinsic("?");
}

/** The items of a list `Fn::Select` picks from, as `flat` reads them: none when unknown. */
function picked(list: unknown): string[] {
  if (Array.isArray(list)) return list.map(flat);
  const split = isIntrinsic(list) ? list["Fn::Split"] : undefined;
  if (!Array.isArray(split)) return [];
  return flat(split[1]).split(String(split[0]));
}

/**
 * A role's ARN written out, rather than referenced: `:role/` after `flat`, so a placeholder
 * where `iam` or the account would be doesn't hide it.
 */
const ROLE_ARN = /:role\//;
/** Whether a value writes out a role's ARN. */
const writesRoleArn = (value: unknown) => texts(value).some((text) => ROLE_ARN.test(text));

interface Scan {
  /** What the scan can't read, or doesn't allow whatever the snapshot says. */
  problems: string[];
  /** Each line for the snapshot, sorted. */
  keys: string[];
}

/**
 * The templates' whole IAM surface, as lines for the snapshot:
 * - each statement of a role's identity and trust policies, held by the role;
 * - each statement of a resource policy (a key, bucket or queue policy, a log group's or an
 *   endpoint's), held by the resource and its property;
 * - each role or instance profile a resource runs as or names: `<holder> <path> -> <target>`;
 * - each managed policy and permissions boundary: `<holder> managed|boundary <ARN>`;
 * - any other value under an IAM-like key, and any object with a principal, whole.
 *
 * And every problem, failing closed:
 * - a resource type that isn't in `SCANNED` or `GRANTS_NOTHING`, or a template `Transform`;
 * - a statement or value it doesn't recognise, and a managed policy outside its allow-list;
 * - a role or instance profile that isn't one in the templates (a literal ARN, an import);
 * - outside IAM, and in any output, a role ARN written out; and outside IAM, an import that no
 *   stack of the app exports, or one that's a role or instance profile;
 * - a policy attached to anything but roles in the templates;
 * - a custom resource whose handler isn't a Lambda in the templates.
 */
function scan(templates: Templates): Scan {
  const problems: string[] = [];
  const keys: string[] = [];
  // What each export of the app is: the type it references, if it's a resource.
  const exported = new Map<unknown, string>();
  for (const [stack, { Resources: resources, Outputs: outputs }] of Object.entries(templates)) {
    for (const [name, output] of Object.entries(outputs ?? {})) {
      exported.set(output.Export?.Name, resources[target(output.Value) ?? ""]?.Type ?? "a value");
      if (writesRoleArn(output.Value))
        problems.push(`${stack}/${name} (output): a role ARN written out`);
    }
  }
  for (const [stack, { Resources: resources, Transform, env }] of Object.entries(templates)) {
    if (Transform !== undefined) problems.push(`${stack}: a Transform, which changes the template`);
    for (const [id, resource] of Object.entries(resources)) {
      const problem = (text: string) => problems.push(`${stack}/${id} (${resource.Type}): ${text}`);
      const props = resource.Properties ?? {};
      // A document's statements, each a line held by `held`. `once` reports a problem only for
      // the first of the holders that share a document.
      const reported = new Set<unknown>();
      const addStatements = (held: string, document: unknown, once: boolean) => {
        const statements = statementsOf(document);
        const report = (text: string) => {
          if (!once || !reported.has(text)) problem(text);
          reported.add(text);
        };
        if (typeof statements === "string") {
          report(statements);
          return;
        }
        for (const statement of statements) {
          const odd = statementProblem(statement, resources);
          if (odd !== undefined) {
            report(odd);
            continue;
          }
          const key = statementKey(held, statement, (value) => canonical(value, env));
          if (key === undefined) report(`an unrecognised value: ${JSON.stringify(statement)}`);
          else keys.push(key);
        }
      };
      if (!KNOWN_TYPES.has(resource.Type)) problem("a type the scan doesn't know");
      const scanned = SCANNED[resource.Type];
      const walked = walk(
        props,
        (path) =>
          // A Lambda function's environment variables are named by whoever wrote the function.
          (resource.Type === "AWS::Lambda::Function" && path === "Environment.Variables") ||
          // An identity type's documents are read below, as its roles hold them.
          scanned?.documents.includes(path.replace(/\[\d+\]$/, "")) === true ||
          (scanned !== undefined && /^(Policies\[\d+\]\.)?PolicyName$/.test(path)),
      );
      for (const { path, value, type } of walked.references) {
        if (resources[target(value) ?? ""]?.Type !== type) {
          problem(`not a ${type} in the templates: ${JSON.stringify(value)}`);
        }
        keys.push(`${stack}/${id} ${path} -> ${canonical(value, env) ?? JSON.stringify(value)}`);
      }
      for (const { path, value } of walked.values) {
        const holder = `${stack}/${id}`;
        const last = path.replace(/^.*\./, "");
        if (last === "ManagedPolicyArns" || last === "PermissionsBoundary") {
          const kind = last === "ManagedPolicyArns" ? "managed" : "boundary";
          for (const arn of listed(value)) {
            const text = canonical(arn, env);
            if (text === undefined)
              problem(`an unrecognised ${kind} policy: ${JSON.stringify(arn)}`);
            else keys.push(`${holder} ${kind} ${text}`);
            const name = text?.match(/^arn:⟪Partition⟫:iam::aws:policy\/(.+)$/)?.[1];
            if (kind === "managed" && !ALLOWED_MANAGED_POLICIES.has(name ?? "")) {
              problem(`a managed policy not on the allow-list: ${JSON.stringify(arn)}`);
            }
          }
          continue;
        }
        const isDocument =
          value !== null &&
          typeof value === "object" &&
          !isIntrinsic(value) &&
          "Statement" in value;
        if (isDocument) {
          addStatements(`${holder} ${path}`, value, false);
          continue;
        }
        const shape = normal(value, (leaf) =>
          typeof leaf === "boolean" || typeof leaf === "number"
            ? String(leaf)
            : canonical(leaf, env),
        );
        if (shape === undefined) problem(`an IAM-like value it can't read at ${path}`);
        else keys.push(`${holder} ${path} ${JSON.stringify(shape)}`);
      }
      if (!resource.Type.startsWith("AWS::IAM::")) {
        if (writesRoleArn(props)) problem("a role ARN written out");
        for (const name of imports(props)) {
          const type = exported.get(name);
          if (type === undefined || type === "AWS::IAM::Role" || type.endsWith("InstanceProfile")) {
            problem(`an import of a role, or from outside the app: ${JSON.stringify(name)}`);
          }
        }
      }
      if (resource.Type.startsWith("Custom::") || resource.Type.endsWith("::CustomResource")) {
        const token: unknown = props.ServiceToken;
        const handler = "Fn::GetAtt" in Object(token) ? target(token) : undefined;
        if (resources[handler ?? ""]?.Type !== "AWS::Lambda::Function") {
          problem("a custom resource whose handler isn't a Lambda in the templates");
        }
      }
      if (scanned === undefined) continue;
      if ("Users" in props || "Groups" in props) problem("attached to users or groups");
      // A role holds its own statements, a policy those of each role it's attached to.
      const attached = scanned.roles === undefined ? [] : listed(props[scanned.roles]).map(target);
      // Attached to nothing, a policy grants nothing; it's still in the snapshot, as itself.
      const holders = attached.length === 0 ? [id] : attached;
      const documents = scanned.documents.flatMap((key) =>
        (key === "Policies"
          ? listed(props.Policies).map(
              (policy) => (policy as { PolicyDocument?: unknown } | undefined)?.PolicyDocument,
            )
          : listed(props[key])
        ).map((document) => ({ document, trust: key === "AssumeRolePolicyDocument" })),
      );
      for (const { document, trust } of documents) {
        for (const holder of holders) {
          // Who may assume a role reads apart from what the role may do.
          addStatements(`${stack}/${holder ?? ""}${trust ? " trust" : ""}`, document, true);
        }
      }
    }
  }
  return { problems, keys: keys.sort() };
}

/** Every `Ref` in a value, at any depth. */
function refs(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(refs);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "Ref" && typeof inner === "string" ? [inner] : refs(inner),
  );
}

/** Why a statement can't be read, or undefined when it can. */
function statementProblem(
  statement: Record<string, unknown>,
  resources: Resources,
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
  // A parameter, or anything else the template doesn't hold, is set at deploy time.
  const outside = refs(statement).filter((ref) => PSEUDO[ref] === undefined && !(ref in resources));
  if (outside.length > 0)
    return `a reference to what the template doesn't hold: ${outside.join(", ")}`;
  return undefined;
}

/** The snapshots, one per config shape, next to this file. */
const SNAPSHOTS = join(dirname(fileURLToPath(import.meta.url)), "__snapshots__");
const snapshotPath = (name: string) => join(SNAPSHOTS, `iam-${name}.txt`);
const HEADER = (name: string) =>
  [
    `# The whole IAM surface the ${name} config deploys, from lib/verify-runs.test.ts. One line each:`,
    "# - a statement, after the role holding it (stack/logical ID, then `trust` for its trust",
    "#   policy) or the resource and property holding a resource policy;",
    "# - a role or instance profile a resource names: `<resource> <property> -> <target>`;",
    "# - a managed policy or permissions boundary: `<role> managed|boundary <ARN>`;",
    "# - any other IAM-like value, or object with a principal, after its resource and property.",
    "# The stack's region and account read ⟪Region⟫ and ⟪Account⟫. A diff here is an IAM change:",
    "# review it before updating with `vitest -u`.",
  ].join("\n");
const snapshotText = (name: string, keys: string[]) => `${HEADER(name)}\n${keys.join("\n")}\n`;
/** The committed snapshot's lines. Missing, it throws: a run never passes without one. */
const snapshot = (name: string) =>
  readFileSync(snapshotPath(name), "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"));
/** The lines in the templates and not in the snapshot, and the other way round. */
function diff(templates: Templates, name: string): { added: string[]; removed: string[] } {
  const found = scan(templates);
  if (found.problems.length > 0) throw new Error(found.problems.join("\n"));
  return { added: minus(found.keys, snapshot(name)), removed: minus(snapshot(name), found.keys) };
}

/** The lines of `a` that `b` doesn't have, a repeated line once for each time it's left over. */
function minus(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((line) => {
    const index = left.indexOf(line);
    if (index !== -1) left.splice(index, 1);
    return index === -1;
  });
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

type Statement = Record<string, unknown>;

/** One hand-built template, in us-east-1 and `ACCOUNT`. */
const template = (resources: Resources, stack = "Lgtmoose-Workflow"): Templates => ({
  [stack]: { Resources: resources, env: { region: "us-east-1", account: ACCOUNT } },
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

const ALL = Object.keys(CONFIGS) as Shape[];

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

  it("gives no role access to verify environments, and matches each IAM snapshot", async () => {
    const all = text(on);
    expect(all).not.toContain("lgtmoose/verify");
    expect(all.split(HOST).length - 1).toBe(1);
    const configs: [string, Templates][] = [
      ["off", off],
      ...ALL.map((shape): [string, Templates] => [shape, shapes[shape]]),
    ];
    for (const [name, templates] of configs) {
      const found = scan(templates);
      expect(found.problems, name).toEqual([]);
      await expect(snapshotText(name, found.keys)).toMatchFileSnapshot(snapshotPath(name));
    }
  });

  it("fails on any statement added, removed or changed", () => {
    // The lean templates' difference from the lean snapshot once `change` is made to one statement.
    const after = (
      pick: (statement: Statement, id: string) => boolean,
      change: (statement: Statement, copy: Templates) => void,
    ) => diff(changed(on, pick, change), "lean");
    const proxyPull = (s: Statement, id: string) =>
      id.startsWith("TaskExecutionRoleDefaultPolicy") && says(s, "ecr:BatchGetImage");
    const proxyLogs = (s: Statement, id: string) =>
      id.startsWith("TaskExecutionRoleDefaultPolicy") && says(s, "logs:PutLogEvents");
    const webhook = (s: Statement) => says(s, "github-webhook-secret");
    const gatewayTrust = (s: Statement, id: string) =>
      id.startsWith("GatewayFunctionServiceRole") && "Principal" in s;
    // Widened: image pulls, or log writes, on every resource.
    for (const pick of [proxyPull, proxyLogs]) {
      const found = after(pick, (s) => {
        s.Resource = "*";
      });
      expect(found.added).toEqual([expect.stringMatching(/"Resource":"\*"/)]);
      expect(found.removed).toHaveLength(1);
    }
    // An action added, whatever it is.
    for (const action of ["kms:PutKeyPolicy", "states:UpdateStateMachine", "ecs:StartTask"]) {
      const found = after(webhook, (s) => {
        s.Action = [...listed(s.Action), action];
      });
      expect(found.added, action).toEqual([expect.stringContaining(`"${action}"`)]);
      expect(found.removed, action).toHaveLength(1);
    }
    // A trust policy's principal changed, or turned into a NotPrincipal.
    expect(
      after(gatewayTrust, (s) => {
        s.Principal = { AWS: "*" };
      }).added,
    ).toEqual([expect.stringContaining('"Principal":{"AWS":"*"}')]);
    expect(
      after(gatewayTrust, (s) => {
        s.NotPrincipal = s.Principal;
        delete s.Principal;
      }).added,
    ).toEqual([expect.stringContaining('"NotPrincipal":{"Service":"lambda.amazonaws.com"}')]);
    // A service's trust copied into a role's identity policy.
    expect(
      after(webhook, (s, copy) => {
        const trust = statementsIn(copy).find(({ id, statement }) => gatewayTrust(statement, id));
        Object.assign(s, structuredClone(trust?.statement));
        delete s.Resource;
      }).added,
    ).toEqual([
      expect.stringMatching(
        /^Lgtmoose-Api\/GatewayFunctionServiceRole[0-9A-F]+ \{"Action":"sts:AssumeRole"/,
      ),
    ]);
    // A second secret with the same name but its hash, read instead of the first.
    expect(
      after(
        (s, id) =>
          id.startsWith("MigrateFunctionServiceRoleDefaultPolicy") &&
          says(s, "DatabaseSecretAttachmentE5D1B020"),
        (s, copy) => {
          const data = copy["Lgtmoose-Data"]?.Resources ?? {};
          data.DatabaseSecretAttachment0BADF00D = structuredClone(
            data.DatabaseSecretAttachmentE5D1B020 ?? { Type: "" },
          );
          s.Resource = { Ref: "DatabaseSecretAttachment0BADF00D" };
        },
      ),
    ).toEqual({
      added: [expect.stringContaining("⟪Ref:DatabaseSecretAttachment0BADF00D⟫")],
      removed: [expect.stringContaining("⟪Ref:DatabaseSecretAttachmentE5D1B020⟫")],
    });
    // A Deny, which narrows nothing, turned into an Allow; and a statement removed.
    expect(
      after(
        (s, id) => id.startsWith("ControlTaskTaskRoleDefaultPolicy") && s.Effect === "Deny",
        (s) => {
          s.Effect = "Allow";
        },
      ).added,
    ).toEqual([expect.stringContaining('"Action":"s3:*","Effect":"Allow"')]);
    expect(
      after(webhook, (s) => {
        s.Effect = "Deny";
      }).removed,
    ).toEqual([expect.stringContaining("Lgtmoose-Api/GatewayFunctionServiceRole")]);
  });

  it("pins what each resource runs as, managed policies, boundaries and resource policies", () => {
    // The difference from a snapshot once `change` is made to a copy of the templates.
    const after = (templates: Templates, name: string, change: (copy: Templates) => void) => {
      const copy = structuredClone(templates);
      change(copy);
      return diff(copy, name);
    };
    const resource = (copy: Templates, stack: string, id: string) => {
      const found = copy[stack]?.Resources[id]?.Properties;
      if (found === undefined) throw new Error(`no ${stack}/${id}`);
      return found;
    };
    // The conversation Lambda run as the broker's role, which may write lgtmoose/person/*.
    const broker = { "Fn::GetAtt": ["ReviewBrokerFunctionServiceRole6DA21248", "Arn"] };
    expect(
      after(shapes.personal, "personal", (copy) => {
        const conversation = Object.values(copy["Lgtmoose-Workflow"]?.Resources ?? {}).find(
          (r) =>
            r.Properties?.Description === "Handles @lgtmoose commands in pull request comments.",
        );
        if (conversation?.Properties === undefined) throw new Error("no conversation Lambda");
        conversation.Properties.Role = broker;
      }),
    ).toEqual({
      added: [
        expect.stringMatching(
          /^Lgtmoose-Workflow\/ConversationFunction[0-9A-F]+ Role -> ⟪GetAtt:ReviewBrokerFunctionServiceRole6DA21248\.Arn⟫$/,
        ),
      ],
      removed: [expect.stringContaining("Role -> ⟪GetAtt:ConversationFunctionServiceRole")],
    });
    // Another managed policy, and a permissions boundary, on the gateway's role.
    const aws = (name: string) => ({
      "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:iam::aws:policy/${name}`]],
    });
    const gateway = (copy: Templates) =>
      resource(copy, "Lgtmoose-Api", "GatewayFunctionServiceRoleF00C07F4");
    expect(
      after(on, "lean", (copy) => {
        const role = gateway(copy);
        role.ManagedPolicyArns = [
          ...listed(role.ManagedPolicyArns),
          aws("service-role/AWSLambdaVPCAccessExecutionRole"),
        ];
        role.PermissionsBoundary = aws("AdministratorAccess");
      }).added.sort(),
    ).toEqual([
      "Lgtmoose-Api/GatewayFunctionServiceRoleF00C07F4 boundary arn:⟪Partition⟫:iam::aws:policy/AdministratorAccess",
      "Lgtmoose-Api/GatewayFunctionServiceRoleF00C07F4 managed arn:⟪Partition⟫:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole",
    ]);
    // The handoff key's policy letting another role decrypt, without the handoff's condition.
    expect(
      after(shapes.personal, "personal", (copy) => {
        const key = resource(copy, "Lgtmoose-Workflow", "PersonalHandoffKeyA6E05B4E");
        (key.KeyPolicy as { Statement: Statement[] }).Statement.push({
          Effect: "Allow",
          Action: "kms:Decrypt",
          Principal: { AWS: { "Fn::GetAtt": ["ConversationFunctionServiceRoleBBAB46E1", "Arn"] } },
          Resource: "*",
        });
      }).added,
    ).toEqual([
      expect.stringContaining(
        'PersonalHandoffKeyA6E05B4E KeyPolicy {"Action":"kms:Decrypt","Effect":"Allow"',
      ),
    ]);
    // Any type: a log group's policy and a Lambda permission go in whole; a role named by name
    // must be one in the templates; an IAM-like value it can't read fails.
    const found = scan(
      template({
        Logs: {
          Type: "AWS::Logs::LogGroup",
          Properties: {
            ResourcePolicyDocument: {
              Statement: [
                { Effect: "Allow", Action: "logs:PutLogEvents", Principal: "*", Resource: "*" },
              ],
            },
          },
        },
        Invoke: {
          Type: "AWS::Lambda::Permission",
          Properties: { Action: "lambda:InvokeFunction", FunctionName: "f", Principal: "*" },
        },
        Domain: { Type: "AWS::SQS::Queue", Properties: { DomainIAMRoleName: "admin" } },
        Odd: {
          Type: "AWS::SQS::Queue",
          Properties: { RedrivePolicy: { "Fn::If": ["C", "a", "b"] } },
        },
      }),
    );
    expect(found.keys).toEqual([
      "Lgtmoose-Workflow/Domain DomainIAMRoleName -> admin",
      'Lgtmoose-Workflow/Invoke Properties {"Action":"lambda:InvokeFunction","FunctionName":"f","Principal":"*"}',
      'Lgtmoose-Workflow/Logs ResourcePolicyDocument {"Action":"logs:PutLogEvents","Effect":"Allow","Principal":"*","Resource":"*"}',
    ]);
    expect(found.problems).toEqual([
      expect.stringContaining(
        'Domain (AWS::SQS::Queue): not a AWS::IAM::Role in the templates: "admin"',
      ),
      expect.stringContaining(
        "Odd (AWS::SQS::Queue): an IAM-like value it can't read at RedrivePolicy",
      ),
    ]);
  });

  it("fails closed on a statement it can't read", () => {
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
    // A policy on a role of its own, and what the scan makes of it.
    const scanned = (statement: unknown) =>
      scan(
        template({
          Holder: { Type: "AWS::IAM::Role", Properties: {} },
          Grant: {
            Type: "AWS::IAM::Policy",
            Properties: { Roles: [{ Ref: "Holder" }], PolicyDocument: { Statement: [statement] } },
          },
        }),
      );
    // The stack's region and account read as pseudo parameters; nothing else is changed.
    const statement = { Effect: "Allow", Action: get, Resource: arn("lgtmoose/github-app-??????") };
    expect(scanned(statement)).toEqual({
      problems: [],
      keys: [
        "Lgtmoose-Workflow/Grant Roles -> ⟪Ref:Holder⟫",
        `Lgtmoose-Workflow/Holder {"Action":"${get}","Effect":"Allow","Resource":"${secret("lgtmoose/github-app-??????")}"}`,
      ],
    });
    for (const odd of [
      // Intrinsics it doesn't recognise, in Action, Resource or Effect, and parameters.
      { Effect: "Allow", Action: { "Fn::If": ["C", get, "s3:GetObject"] }, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { "Fn::If": ["C", arn("a"), arn("b")] } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Sub": "arn:aws:secretsmanager:${Name}" } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Select": [0, [arn("a"), arn("b")]] } },
      { Effect: { "Fn::If": ["C", "Allow", "Deny"] }, Action: get, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { Ref: "SecretArnParameter" } },
      { "Fn::If": ["C", { Effect: "Allow", Action: get, Resource: "*" }, {}] },
      { Effect: "Allow", Action: get, Resource: "*", Extra: true },
    ]) {
      expect(scanned(odd).problems, JSON.stringify(odd)).toHaveLength(1);
    }
    // A role's own policies and managed policies: one it can't read, or outside the allow-list.
    const roleWith = (props: Record<string, unknown>) =>
      scan(template({ Holder: { Type: "AWS::IAM::Role", Properties: props } })).problems;
    expect(roleWith({ Policies: { "Fn::If": ["C", [], []] } })).toHaveLength(1);
    const aws = (name: string) => ({
      "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:iam::aws:policy/${name}`]],
    });
    for (const managed of [
      aws("SecretsManagerReadWrite"),
      aws("AdministratorAccess"),
      aws("ReadOnlyAccess"),
      { Ref: "SomeManagedPolicy" },
    ]) {
      expect(roleWith({ ManagedPolicyArns: [managed] }), JSON.stringify(managed)).toHaveLength(1);
    }
    expect(
      roleWith({ ManagedPolicyArns: [aws("service-role/AWSLambdaBasicExecutionRole")] }),
    ).toEqual([]);
  });

  it("fails on a type it doesn't know, and on a Transform", () => {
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
      expect(scan(template({ Odd: { Type: type, Properties: props } })).problems).toEqual([
        expect.stringContaining("a type the scan doesn't know"),
      ]);
    }
    // Its role references are still followed.
    const firehose = { Type: "AWS::KinesisFirehose::DeliveryStream", Properties: {} };
    const stream = { S3DestinationConfiguration: { RoleARN: literalRole } };
    expect(scan(template({ Odd: { ...firehose, Properties: stream } })).problems).toEqual([
      expect.stringContaining("a type the scan doesn't know"),
      expect.stringContaining("not a AWS::IAM::Role in the templates"),
      expect.stringContaining("a role ARN written out"),
    ]);
    const launch = { LaunchTemplateData: { IamInstanceProfile: { Arn: literalRole } } };
    expect(
      scan(template({ Odd: { Type: "AWS::EC2::LaunchTemplate", Properties: launch } })).problems,
    ).toEqual([
      expect.stringContaining("a type the scan doesn't know"),
      expect.stringContaining("not a AWS::IAM::InstanceProfile in the templates"),
      expect.stringContaining("a role ARN written out"),
    ]);
    const transformed: Templates = {
      Extra: { Resources: {}, Transform: "AWS::Serverless-2016-10-31" },
    };
    expect(scan(transformed).problems).toEqual([expect.stringContaining("a Transform")]);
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
      scan(template({ lambda, iamRole, profile, ...resources })).problems;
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
    // A literal ARN or an import is also caught by the backstop, so it gives two problems.
    for (const [resource, count] of [
      // A literal ARN, an import, or something that isn't a role.
      [{ Type: "AWS::Lambda::Function", Properties: { Role: literalRole } }, 2],
      [{ Type: "AWS::Lambda::Function", Properties: { Role: imported } }, 2],
      [
        {
          Type: "AWS::ECS::TaskDefinition",
          Properties: { TaskRoleArn: { "Fn::GetAtt": ["lambda", "Arn"] } },
        },
        1,
      ],
      [{ Type: "AWS::ECS::TaskDefinition", Properties: { ExecutionRoleArn: literalRole } }, 2],
      [{ Type: "AWS::StepFunctions::StateMachine", Properties: { RoleArn: imported } }, 2],
      [{ Type: "AWS::Scheduler::Schedule", Properties: { Target: { RoleArn: literalRole } } }, 2],
      [{ Type: "AWS::ApiGatewayV2::Integration", Properties: { CredentialsArn: literalRole } }, 2],
      [{ Type: "AWS::ApiGatewayV2::Api", Properties: { CredentialsArn: "admin-role" } }, 1],
      [{ Type: "AWS::IAM::InstanceProfile", Properties: { Roles: ["admin"] } }, 1],
      [{ Type: "AWS::EC2::Instance", Properties: { IamInstanceProfile: "outside-profile" } }, 1],
      [{ Type: "AWS::EC2::Instance", Properties: { IamInstanceProfile: { Ref: "iamRole" } } }, 1],
      // A policy attached to anything but roles in the templates.
      [
        {
          Type: "AWS::IAM::Policy",
          Properties: { Roles: ["admin"], PolicyDocument: { Statement: [] } },
        },
        1,
      ],
      [
        {
          Type: "AWS::IAM::Policy",
          Properties: { Users: ["x"], PolicyDocument: { Statement: [] } },
        },
        1,
      ],
      // A custom resource handled by anything but a Lambda in the templates.
      [{ Type: "Custom::AWS", Properties: { ServiceToken: literalRole } }, 2],
      [{ Type: "Custom::AWS", Properties: { ServiceToken: { Ref: "lambda" } } }, 1],
      [
        {
          Type: "AWS::CloudFormation::CustomResource",
          Properties: { ServiceToken: { "Fn::GetAtt": ["iamRole", "Arn"] } },
        },
        1,
      ],
    ] as const) {
      expect(problems({ Odd: resource }), JSON.stringify(resource)).toHaveLength(count);
    }
    // The backstop: a role ARN or an import anywhere else in a resource that isn't IAM.
    const joined = {
      "Fn::Join": [
        "",
        ["arn:", { Ref: "AWS::Partition" }, ":iam::", { Ref: "AWS::AccountId" }, ":role/admin"],
      ],
    };
    const delimited = {
      "Fn::Join": [
        ":",
        ["arn", { Ref: "AWS::Partition" }, "iam", "", { Ref: "AWS::AccountId" }, "role/admin"],
      ],
    };
    const accountPiece = { "Fn::Join": ["", ["arn:aws:iam::", ACCOUNT, ":role/admin"]] };
    // `iam` picked out of a list, or given as a variable.
    const selected = {
      "Fn::Join": ["", ["arn:aws:", { "Fn::Select": [0, ["iam"]] }, "::123456789012:role/admin"]],
    };
    const substituted = { "Fn::Sub": ["arn:aws:${s}::123456789012:role/admin", { s: "iam" }] };
    // Or anything it can't evaluate in its place.
    const unknown = {
      "Fn::Join": ["", ["arn:aws:", { "Fn::GetAtt": ["x", "y"] }, "::123456789012:role/admin"]],
    };
    for (const resource of [
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "role", Value: delimited }] } },
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "role", Value: accountPiece }] } },
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "r", Value: selected }] } },
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "r", Value: substituted }] } },
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "r", Value: unknown }] } },
      {
        Type: "AWS::Lambda::Function",
        Properties: { Environment: { Variables: { R: literalRole } } },
      },
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "role", Value: joined }] } },
      { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "x", Value: imported }] } },
      {
        Type: "AWS::SQS::Queue",
        Properties: {
          Tags: [{ Key: "x", Value: { "Fn::Sub": "arn:${AWS::Partition}:iam::1:role/r" } }],
        },
      },
    ]) {
      expect(problems({ Odd: resource }), JSON.stringify(resource)).toEqual([
        expect.stringMatching(
          /a role ARN written out|an import of a role, or from outside the app/,
        ),
      ]);
    }
    // A custom resource's own `Variables` are followed; only a Lambda's environment isn't.
    expect(
      problems({
        Odd: {
          Type: "Custom::AWS",
          Properties: {
            ServiceToken: { "Fn::GetAtt": ["lambda", "Arn"] },
            Variables: { RoleArn: { "Fn::GetAtt": ["lambda", "Arn"] } },
          },
        },
      }),
    ).toEqual([expect.stringContaining("not a AWS::IAM::Role in the templates")]);
    // An import is fine from a stack of the app, unless what it exports is a role or profile, or
    // its value writes out a role's ARN.
    const exporting = (value: unknown): Templates => ({
      ...template({
        Queue: { Type: "AWS::SQS::Queue", Properties: { Tags: [{ Key: "x", Value: imported }] } },
      }),
      "Lgtmoose-Data": {
        Resources: { iamRole, lambda, profile },
        Outputs: { Out: { Value: value, Export: { Name: "SomeRoleArn" } } },
      },
    });
    expect(scan(exporting({ "Fn::GetAtt": ["lambda", "Arn"] })).problems).toEqual([]);
    expect(scan(exporting({ "Fn::GetAtt": ["iamRole", "Arn"] })).problems).toEqual([
      expect.stringContaining('an import of a role, or from outside the app: "SomeRoleArn"'),
    ]);
    expect(scan(exporting({ Ref: "profile" })).problems).toEqual([
      expect.stringContaining('an import of a role, or from outside the app: "SomeRoleArn"'),
    ]);
    expect(scan(exporting(literalRole)).problems).toEqual([
      expect.stringContaining("Lgtmoose-Data/Out (output): a role ARN written out"),
    ]);
    // The NAT instance given a profile from outside the templates.
    const nat = structuredClone(on);
    const instance = Object.values(nat["Lgtmoose-Network"]?.Resources ?? {}).find(
      (resource) => resource.Type === "AWS::EC2::Instance",
    );
    if (instance?.Properties === undefined) throw new Error("no NAT instance");
    instance.Properties.IamInstanceProfile = "outside-profile";
    expect(scan(nat).problems).toEqual([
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
    expect(scan(templatesOf(app)).problems).toEqual([
      expect.stringContaining("role/admin"),
      expect.stringContaining("a role ARN written out"),
    ]);
  });

  it("holds each statement to its holder, its condition and its principal", () => {
    // The statements in the personal templates, and not in their snapshot, once `change` is made
    // to the statement `pick` picks.
    const after = (
      pick: (statement: Statement, id: string) => boolean,
      change: (statement: Statement, copy: Templates) => void,
    ) => diff(changed(shapes.personal, pick, change), "personal").added;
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
    ).toEqual([expect.stringContaining("Lgtmoose-Workflow/PersonalSandboxclaudeTaskTaskRole")]);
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
    ).toEqual([expect.stringContaining("Lgtmoose-Workflow/ConversationFunctionServiceRole")]);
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
      ).toEqual([expect.stringContaining("Lgtmoose-Workflow/ReviewPresignerRole")]);
    }
  });

  it("reads intrinsics apart from literals that look like them", () => {
    const env = on["Lgtmoose-Workflow"]?.env;
    const written = canonical({ "Fn::GetAtt": ["ReviewPresignerRole6E78C811", "Arn"] }, env);
    expect(written).toBe(intrinsic("GetAtt:ReviewPresignerRole6E78C811.Arn"));
    // A literal can't hold the marks.
    expect(canonical(written, env)).toBeUndefined();
    expect(canonical({ "Fn::Join": ["", [String(written)]] }, env)).toBeUndefined();
    // The presign Lambda's grant on the presigner, with `literal` as its resource.
    const naming = (literal: string) =>
      scan(
        changed(
          on,
          (s, id) =>
            id.startsWith("ReviewPresignFunctionServiceRoleDefaultPolicy") &&
            says(s, "ReviewPresignerRole"),
          (s) => {
            s.Resource = literal;
          },
        ),
      );
    expect(naming(String(written)).problems).toHaveLength(1);
    // One that looks like the old form reads as the literal it is.
    const old = "${GetAtt:ReviewPresignerRole.Arn}";
    expect(naming(old).problems).toEqual([]);
    expect(naming(old).keys.join("\n")).toContain(JSON.stringify(old));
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
      const extra = new Stack(app, "Extra", { env: { region: config.region, account: ACCOUNT } });
      new CfnPolicy(extra, "Grant", {
        policyName: "grant",
        policyDocument: {
          Statement: [{ Effect: "Allow", Action: "secretsmanager:*", Resource: "*" }],
        },
      });
    });
    // In another region, against the lean snapshot: only the two grants differ.
    const found = diff(granted, "lean");
    expect(found.removed).toEqual([]);
    expect(found.added).toHaveLength(2);
    expect(found.added).toEqual(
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
