import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { App, ArnFormat, Stack } from "aws-cdk-lib";
import { CfnPolicy, PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
import { AssetManifestArtifact } from "aws-cdk-lib/cx-api";
import {
  VERIFY_RUNS_DEPLOY_LIMITS,
  egressAllowlist,
  VERIFY_AFTER_REVIEW_ENV,
  VERIFY_IMAGES_ENV,
  VERIFY_RUNS_ENV,
  VERIFY_RUNS_ENV_MAX_BYTES,
  VERIFY_SETUP_REGISTRY_HOSTS,
  STACK_OUTPUTS,
  parseDeployConfig,
  readVerifyRunsEnv,
  verifyRunsEnv,
  type DeployConfig,
  type DeployConfigInput,
} from "@lgtmoose/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { COWORKER_MIGRATIONS_DIR } from "./coworker-stack.js";
import { MIGRATIONS_DIR, hashDirectory } from "./data-stack.js";
import { environmentBytes } from "./lambda.js";
import {
  RUNNER_POLL,
  SETUP_FAILURES,
  VERIFY_RUNNER_DEADLINE,
  VERIFY_SETUP_DEADLINE,
} from "./verify-workflow.js";
import { VERIFY_APP_COMMAND } from "./verify-run-tasks.js";
import { VERIFY_SETUP_COMMAND } from "./verify-setup-tasks.js";
import { PROXY_PORT } from "./network-stack.js";
import {
  PROXY_SERVICE_NAME,
  PROXY_URL,
  VERIFY_PROXY_SERVICE_NAME,
  VERIFY_PROXY_URL,
  VERIFY_SETUP_PROXY_SERVICE_NAME,
  VERIFY_SETUP_PROXY_URL,
} from "./proxy-stack.js";

/**
 * Verify runs (NIC-1319, NIC-1321) in the stacks. Off, the default, nothing of them is deployed.
 * On, the conversation Lambda learns which repositories may ask, and the runner gets its own task
 * definition, roles, security group and egress proxy; nothing else changes, and no role anywhere
 * can read a verify environment.
 */

type Resources = Record<
  string,
  { Type: string; Properties?: Record<string, unknown>; [attribute: string]: unknown }
>;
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
    Parameters?: Record<string, unknown>;
    Mappings?: Record<string, unknown>;
    Conditions?: Record<string, unknown>;
    Rules?: Record<string, unknown>;
    Outputs?: Record<string, { Value?: unknown; Export?: { Name?: unknown } }>;
    env?: Env;
    /** Each asset the stack's asset manifest lists, by hash: `<stack>/<its display name>`. */
    assets?: Record<string, string>;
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
/** Two base images (NIC-1358): a run task each, picked by name. */
const images = [
  { name: "node24", ref: `public.ecr.aws/docker/library/node:24-slim@sha256:${"a".repeat(64)}` },
  { name: "python312", ref: `public.ecr.aws/docker/library/python@sha256:${"b".repeat(64)}` },
];
/** A deployment's own registry, for the setup proxy only (NIC-1382). */
const SETUP_HOST = "npm.internal.example.com";
const verify = { enabled: true, repos, hosts, images, setupHosts: [SETUP_HOST] };

/**
 * The config shapes the IAM scan runs on. Lean is the default; standard also has the coworker's
 * stack (NIC-1490), so its grants are in a snapshot; personal has personal providers.
 */
const CONFIGS = {
  lean: parseDeployConfig({ ...base, verify }),
  standard: parseDeployConfig({
    ...base,
    profile: "standard",
    verify,
    coworker: {
      enabled: true,
      model: {
        id: "test-model",
        pricing: {
          inputPerMTok: 3,
          outputPerMTok: 15,
          cacheWritePerMTok: 3.75,
          cacheReadPerMTok: 0.3,
        },
      },
    },
  }),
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
 * Each keeps its own region and account, which its ARNs may hold as text, and the assets its
 * manifest lists, each named as CDK names it. An asset without a name isn't listed.
 */
function templatesOf(app: App): Templates {
  return Object.fromEntries(
    app.synth().stacksRecursively.map((stack) => {
      const { region, account } = stack.environment;
      const assets = stack.dependencies
        .filter((dependency) => dependency instanceof AssetManifestArtifact)
        .flatMap(({ contents }) => [
          ...Object.entries(contents.files ?? {}),
          ...Object.entries(contents.dockerImages ?? {}),
        ])
        .flatMap(([hash, { displayName }]) =>
          displayName === undefined ? [] : [[hash, `${stack.stackName}/${displayName}`]],
        );
      return [
        stack.stackName,
        {
          ...(stack.template as Templates[string]),
          env: { region, account },
          assets: Object.fromEntries(assets),
        },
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

function dashboardEnv(templates: Templates): Record<string, unknown> {
  const fn = Object.values(templates["Lgtmoose-Dashboard"]?.Resources ?? {}).find(
    (resource) => resource.Type === "AWS::Lambda::Function" && resource.Properties?.Environment,
  );
  if (fn === undefined) throw new Error("no dashboard Lambda");
  return (
    (fn.Properties?.Environment as { Variables: Record<string, unknown> } | undefined)?.Variables ??
    {}
  );
}

/** The one state machine in the Workflow stack whose logical ID starts so. */
function stateMachine(templates: Templates, prefix: string): Resources[string] {
  const found = Object.entries(templates["Lgtmoose-Workflow"]?.Resources ?? {}).filter(
    ([id, { Type }]) => Type === "AWS::StepFunctions::StateMachine" && id.startsWith(prefix),
  );
  const [[, resource] = []] = found;
  if (found.length !== 1 || resource === undefined) {
    throw new Error(`expected one state machine, found ${found.length}`);
  }
  return resource;
}

/** The steps of a state machine given the job queue, and its URL, as the definition has it. */
function queueSteps(machine: Resources[string]): [string, unknown][] {
  return Object.entries(definitionOf(machine).States).flatMap(([step, state]) => {
    const urls = [
      ...JSON.stringify(state).matchAll(/"Name":"JOB_QUEUE_URL","Value":("[^"]*")/g),
    ].map(([, url]) => url);
    return urls.map((url): [string, unknown] => [step, url]);
  });
}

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
 * and of any other type, is in the snapshot as a resource setting.
 */
const SCANNED: Record<string, { documents: string[]; roles?: string }> = {
  "AWS::IAM::Role": { documents: ["AssumeRolePolicyDocument", "Policies"] },
  "AWS::IAM::Policy": { documents: ["PolicyDocument"], roles: "Roles" },
};
/**
 * Every other type the templates may hold, by what its IAM is. A type in neither list fails.
 * Whatever the type, every property but those `UNPINNED` lists is in the snapshot.
 */
const OTHER_TYPES: Record<string, string[]> = {
  "Settings only: every one is in the snapshot.": [
    "AWS::ApiGatewayV2::Api",
    "AWS::ApiGatewayV2::Integration",
    "AWS::ApiGatewayV2::Route",
    "AWS::ApiGatewayV2::Stage",
    "AWS::CloudFront::Distribution",
    "AWS::CloudFront::Function",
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
    "AWS::ECR::PullThroughCacheRule",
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

/**
 * A table's entry for a name from a template, or undefined: never what the object inherits, so
 * `toString` or `constructor` is no entry.
 */
const pick = <T>(table: Readonly<Record<string, T>> | undefined, name: string): T | undefined =>
  table !== undefined && Object.hasOwn(table, name) ? table[name] : undefined;

/**
 * A text's parts: each intrinsic, ⟪ to its matching ⟫, and the text between. Undefined when
 * they don't match.
 */
function parts(text: string): { intrinsic: boolean; text: string }[] | undefined {
  const found: { intrinsic: boolean; text: string }[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "⟪") {
      if (depth === 0 && i > start) found.push({ intrinsic: false, text: text.slice(start, i) });
      if (depth === 0) start = i;
      depth += 1;
    } else if (char === "⟫") {
      depth -= 1;
      if (depth < 0) return undefined;
      if (depth === 0) {
        found.push({ intrinsic: true, text: text.slice(start, i + 1) });
        start = i + 1;
      }
    }
  }
  if (depth !== 0) return undefined;
  if (start < text.length) found.push({ intrinsic: false, text: text.slice(start) });
  return found;
}

/**
 * Whether an intrinsic is a bare reference: `Ref`, `Fn::GetAtt`, `Fn::ImportValue` or a pseudo
 * parameter, or an `Fn::Select` of an `Fn::Split` of references alone. No literal text is ever
 * inside one, so taking intrinsics out of a line takes out no text.
 */
function isReference(marker: string): boolean {
  const content = marker.slice(1, -1);
  if (/^((Ref|GetAtt|Import):[^⟪⟫]*|Partition|Region|Account|URLSuffix)$/.test(content)) {
    return true;
  }
  const select = content.match(/^Select:\d+:Split:([^⟪⟫]*):(⟪.*⟫)$/);
  return select !== null && onlyReferences(select[2] ?? "");
}

/** Whether a text is references alone, with no literal text. */
const onlyReferences = (text: string): boolean =>
  parts(text)?.every((part) => part.intrinsic && isReference(part.text)) ?? false;

/** Whether a value is one intrinsic function or `Ref`, not a plain object. */
const isIntrinsic = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  /^(Ref|Fn::.*)$/.test(Object.keys(value)[0] ?? "");

/**
 * A value as plain text, from only these forms: text, `Ref`, `Fn::GetAtt`, `Fn::ImportValue`,
 * and `Fn::Join`, `Fn::Split`, `Fn::Select`, `Fn::Sub` and `Fn::Base64` as `marked` reads them.
 * Anything else is undefined: unrecognised. The stack's own region and account, as
 * text, read as pseudo parameters, so one snapshot fits any region; an import reads as the
 * value `exports` gives it.
 */
function canonical(
  value: unknown,
  env: Env | undefined,
  exports?: Map<string, string | undefined>,
): string | undefined {
  // An import reads as the value it imports, when that's known.
  let text = marked(value)?.replace(
    /⟪Import:([^⟪⟫]*)⟫/g,
    (whole, name: string) => exports?.get(name) ?? whole,
  );
  if (env !== undefined && /^\d{12}$/.test(env.account)) {
    text = text?.replaceAll(env.account, PSEUDO["AWS::AccountId"] ?? "");
  }
  if (env !== undefined && /^[a-z]{2}(-[a-z]+)+-\d$/.test(env.region)) {
    text = text?.replaceAll(env.region, PSEUDO["AWS::Region"] ?? "");
  }
  // Each intrinsic left is a bare reference, an import's value included.
  const pieces = text === undefined ? undefined : parts(text);
  if (pieces === undefined) return undefined;
  return pieces.every((part) => !part.intrinsic || isReference(part.text)) ? text : undefined;
}

/** Text with no intrinsic in it: what CloudFormation writes as is. */
const isPlain = (text: unknown): boolean => typeof text === "string" && !/[⟪⟫]/.test(text);

/**
 * `canonical` before the region and account are written as pseudo parameters. Each function
 * whose inputs are all plain text is evaluated, as CloudFormation would: `Fn::Join`, `Fn::Split`,
 * `Fn::Select`, `Fn::Sub` and `Fn::Base64`. Only what's known at deploy time alone (`Ref`,
 * `Fn::GetAtt`, `Fn::ImportValue`, a pseudo parameter, and an `Fn::Select` of an `Fn::Split` of
 * one) stays an intrinsic, so no text check meets an intrinsic it could have read through.
 */
function marked(value: unknown): string | undefined {
  const evaluated = evaluate(value);
  return typeof evaluated === "string" ? evaluated : undefined;
}

/** A value as `marked` writes it, or as a list of those for `Fn::Split` of plain text. */
function evaluate(value: unknown): string | string[] | undefined {
  if (typeof value === "string") return LITERAL.test(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.map(marked);
    return items.every((item) => item !== undefined) ? (items as string[]) : undefined;
  }
  if (!isIntrinsic(value)) return undefined;
  if (typeof value.Ref === "string") {
    return pick(PSEUDO, value.Ref) ?? intrinsic(`Ref:${value.Ref}`);
  }
  const att = value["Fn::GetAtt"];
  if (Array.isArray(att) && att.length === 2 && att.every((part) => typeof part === "string")) {
    return intrinsic(`GetAtt:${String(att[0])}.${String(att[1])}`);
  }
  const imported = value["Fn::ImportValue"];
  if (typeof imported === "string") return intrinsic(`Import:${imported}`);
  if ("Fn::Sub" in value) return substituted(value["Fn::Sub"]);
  const join = value["Fn::Join"];
  if (Array.isArray(join) && join.length === 2 && typeof join[0] === "string") {
    const items = evaluate(join[1]);
    if (!Array.isArray(items)) return undefined;
    // An ARN built from references joins with nothing between; any other join, of plain text.
    return join[0] === "" || items.every(isPlain) ? items.join(join[0]) : undefined;
  }
  const split = value["Fn::Split"];
  if (Array.isArray(split) && split.length === 2 && typeof split[0] === "string") {
    const whole = evaluate(split[1]);
    return typeof whole === "string" && isPlain(whole) && split[0] !== ""
      ? whole.split(split[0])
      : undefined;
  }
  const base64 = value["Fn::Base64"];
  if (base64 !== undefined) {
    const text = evaluate(base64);
    return typeof text === "string" && isPlain(text)
      ? Buffer.from(text).toString("base64")
      : undefined;
  }
  const select = value["Fn::Select"];
  if (Array.isArray(select) && select.length === 2) {
    return selected(select[0], select[1]);
  }
  return undefined;
}

/** `Fn::Sub`, with its own variables and pseudo parameters, `${!Text}` as `${Text}`. */
function substituted(sub: unknown): string | undefined {
  const [body, map] = Array.isArray(sub) ? sub : [sub, {}];
  if (typeof body !== "string" || !LITERAL.test(body)) return undefined;
  if (map === null || typeof map !== "object" || Array.isArray(map)) return undefined;
  const own = new Map(
    Object.entries(map as Record<string, unknown>).map(([name, inner]) => [name, marked(inner)]),
  );
  let unread = false;
  const text = body.replace(/\$\{([^}]*)\}/g, (_, name: string) => {
    if (name.startsWith("!")) return `\${${name.slice(1)}}`;
    // The map's own entry, even one it can't read, before a pseudo parameter. A `${Resource}`
    // or a parameter isn't something this reads.
    const found = own.has(name) ? own.get(name) : pick(PSEUDO, name);
    if (found === undefined) unread = true;
    return found ?? "";
  });
  return unread ? undefined : text;
}

/** `Fn::Select`: an item of a list or of plain text split, or an intrinsic of a split reference. */
function selected(index: unknown, list: unknown): string | undefined {
  let at = -1;
  if (typeof index === "number") at = index;
  else if (typeof index === "string" && /^\d+$/.test(index)) at = Number(index);
  if (!Number.isInteger(at) || at < 0) return undefined;
  const items = evaluate(list);
  if (Array.isArray(items)) return items[at];
  // An ARN's part, as CDK takes a task definition's family from its ARN.
  const [delimiter, whole] = ((list as Record<string, unknown> | undefined)?.["Fn::Split"] ??
    []) as unknown[];
  const inner = marked(whole);
  // Only of references alone: literal text inside an intrinsic would hide from the text checks.
  if (
    typeof delimiter === "string" &&
    LITERAL.test(delimiter) &&
    inner !== undefined &&
    onlyReferences(inner)
  ) {
    return intrinsic(`Select:${at}:Split:${delimiter}:${inner}`);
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

/** A role or instance profile a resource names, by property path, with the type it must be. */
interface Reference {
  path: string;
  value: unknown;
  type: string;
}

/**
 * Every role or instance profile a resource's properties name, at any depth, but under the
 * paths `skip` names: under a key like `Role`, `RoleArn`, `Roles`, `CredentialsArn` or
 * `DomainIAMRoleName`, a role; under `IamInstanceProfile` (its `Arn` or `Name` too), a profile.
 */
function references(value: unknown, skip: (path: string) => boolean, path = ""): Reference[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => references(item, skip, `${path}[${i}]`));
  }
  if (value === null || typeof value !== "object" || isIntrinsic(value)) return [];
  return Object.entries(value).flatMap(([key, inner]): Reference[] => {
    const at = path === "" ? key : `${path}.${key}`;
    if (skip(at)) return [];
    if (ROLE_KEY.test(key)) {
      return listed(inner).map((role) => ({ path: at, value: role, type: "AWS::IAM::Role" }));
    }
    if (/^iaminstanceprofile$/i.test(key)) {
      const profiles =
        isIntrinsic(inner) || typeof inner !== "object" ? [inner] : Object.values(inner ?? {});
      return profiles.map((profile) => ({
        path: at,
        value: profile,
        type: "AWS::IAM::InstanceProfile",
      }));
    }
    return references(inner, skip, at);
  });
}

/** Every `Fn::ImportValue` in a value, at any depth. */
function imports(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(imports);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "Fn::ImportValue" ? [inner] : imports(inner),
  );
}

/** Every logical ID a value refers to with `Ref` or `Fn::GetAtt`, at any depth. */
function targets(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(targets);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    if (key === "Ref" && typeof inner === "string") return [inner];
    if (key === "Fn::GetAtt" && Array.isArray(inner)) return [String(inner[0])];
    return targets(inner);
  });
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
      Object.hasOwn(named, name) ? flat(named[name]) : intrinsic("?"),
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

/**
 * Properties left out of the snapshot, by type (`*` for every type), each with why it can't
 * change who may do what. Every other property of every resource is in it.
 */
const UNPINNED: Record<string, Record<string, string>> = {
  "*": {
    // `statementProblem` fails any statement that conditions on them.
    Tags: "Labels only: no statement conditions on a resource's or principal's tags.",
  },
  "AWS::Lambda::Function": {
    Description: "Text for people.",
    MemorySize: "Capacity.",
    Timeout: "How long a run may take.",
  },
  "AWS::Logs::LogGroup": {
    RetentionInDays: "How long logs are kept.",
  },
  "Custom::LogRetention": {
    RetentionInDays: "How long logs are kept.",
  },
  // The statements are read on their own, held by the roles the policy is attached to.
  "AWS::IAM::Policy": {
    PolicyName: "A name only.",
  },
};

/**
 * Resource attributes besides `Type` and `Properties`: those in the snapshot, and those left out
 * because they can't change what's deployed.
 */
const PINNED_ATTRIBUTES = [
  "Condition",
  "DeletionPolicy",
  "UpdateReplacePolicy",
  "CreationPolicy",
  "UpdatePolicy",
];
const UNPINNED_ATTRIBUTES: Record<string, string> = {
  DependsOn: "Orders creation only.",
  Metadata: "CDK's construct paths and asset notes.",
};

/** What a value is read against: its stack's environment, and each export's value. */
interface Context {
  env: Env | undefined;
  exports: Map<string, string | undefined>;
}

/**
 * A property value for the snapshot, in its order: text and the intrinsics `canonical` reads as
 * text, any other intrinsic as written with its parts rendered, object keys sorted. A policy
 * document goes to `document`, a line per statement, and reads ⟪Statements⟫ here. Undefined
 * when a literal imitates an intrinsic.
 */
function render(
  value: unknown,
  path: string,
  context: Context,
  document: (path: string, value: unknown) => void,
): unknown {
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  // A Base64 reads as what it encodes, such as an instance's user data, not as its encoding.
  if ((typeof value === "string" || isIntrinsic(value)) && !("Fn::Base64" in Object(value))) {
    const text = canonical(value, context.env, context.exports);
    if (text !== undefined || typeof value === "string") return text;
  }
  if (Array.isArray(value)) {
    const items = value.map((item, i) => render(item, `${path}[${i}]`, context, document));
    return items.includes(undefined) ? undefined : items;
  }
  if (typeof value !== "object") return undefined;
  if (!isIntrinsic(value) && "Statement" in value) {
    document(path, value);
    return intrinsic("Statements");
  }
  const entries = Object.keys(value)
    .sort()
    .map((key) => [
      key,
      render((value as Record<string, unknown>)[key], `${path}.${key}`, context, document),
    ]);
  return entries.some(([, inner]) => inner === undefined) ? undefined : Object.fromEntries(entries);
}

/** The CDK bootstrap's asset bucket and image repository, as `canonical` writes them. */
const ASSET_BUCKET = `cdk-hnb659fds-assets-${intrinsic("Account")}-${intrinsic("Region")}`;
const ASSET_IMAGE = new RegExp(
  `^${intrinsic("Account")}\\.dkr\\.ecr\\.${intrinsic("Region")}\\.${intrinsic("URLSuffix")}/cdk-hnb659fds-container-assets-${intrinsic("Account")}-${intrinsic("Region")}:([0-9a-f]{64})$`,
);
const HEX = /^[0-9a-f]{64}$/;
/** Where a masked hash stands in a line until `scan` labels it. */
const hashMark = (hash: string) => `§${hash}§`;

/** The migrations custom resource, which alone holds the migrations directory's hash. */
const MIGRATIONS = {
  id: "Migrations",
  type: "AWS::CloudFormation::CustomResource",
  token: { "Fn::GetAtt": ["MigrateProviderframeworkonEvent252E0912", "Arn"] },
};

/**
 * A resource's properties with each asset hash, at the only places CDK writes one, marked for
 * `scan` to label: a function's `Code` or a layer's `Content` from the asset bucket, a bucket
 * deployment's `SourceObjectKeys` from it, a container image from the asset repository, and the
 * migrations custom resource's `migrationsHash`. `found` gets each hash with the property it's at.
 */
function maskAssets(
  type: string,
  id: string,
  props: Record<string, unknown>,
  env: Env | undefined,
  found: (hash: string, key: string) => void,
): Record<string, unknown> {
  const copy = structuredClone(props);
  const fromAssets = (bucket: unknown) => canonical(bucket, env) === ASSET_BUCKET;
  const zip = (key: unknown, property: string) => {
    const hash = typeof key === "string" ? key.match(/^([0-9a-f]{64})\.zip$/)?.[1] : undefined;
    if (hash === undefined) return key;
    found(hash, property);
    return `${hashMark(hash)}.zip`;
  };
  const codeKey = type === "AWS::Lambda::LayerVersion" ? "Content" : "Code";
  const code = copy[codeKey] as Record<string, unknown> | undefined;
  if (/^AWS::Lambda::(Function|LayerVersion)$/.test(type) && fromAssets(code?.S3Bucket)) {
    if (code !== undefined) code.S3Key = zip(code.S3Key, codeKey);
  }
  if (type === "Custom::CDKBucketDeployment" && listed(copy.SourceBucketNames).every(fromAssets)) {
    copy.SourceObjectKeys = listed(copy.SourceObjectKeys).map((key) =>
      zip(key, "SourceObjectKeys"),
    );
  }
  if (type === "AWS::ECS::TaskDefinition") {
    for (const container of listed(copy.ContainerDefinitions) as Record<string, unknown>[]) {
      const hash = canonical(container.Image, env)?.match(ASSET_IMAGE)?.[1];
      const sub = (container.Image as { "Fn::Sub"?: unknown } | undefined)?.["Fn::Sub"];
      if (hash !== undefined && typeof sub === "string") {
        found(hash, "ContainerDefinitions");
        container.Image = { "Fn::Sub": sub.replace(hash, hashMark(hash)) };
      }
    }
  }
  const migrations =
    type === MIGRATIONS.type &&
    id === MIGRATIONS.id &&
    JSON.stringify(copy.ServiceToken) === JSON.stringify(MIGRATIONS.token);
  if (migrations && typeof copy.migrationsHash === "string" && HEX.test(copy.migrationsHash)) {
    found(copy.migrationsHash, "migrationsHash");
    copy.migrationsHash = hashMark(copy.migrationsHash);
  }
  return copy;
}

/**
 * A state machine's definition as lines: `StartAt` and each other top-level setting, and each
 * state, the ones a state runs (`Iterator`, `ItemProcessor`, `Branches`) as definitions of
 * their own under it. Each line is a path and its value, keys sorted.
 */
function definitionLines(definition: Record<string, unknown>, path: string): string[] {
  return Object.entries(definition).flatMap(([key, value]): string[] => {
    if (key !== "States" || value === null || typeof value !== "object") {
      return [`${path}.${key} ${JSON.stringify(sorted(value))}`];
    }
    return Object.entries(value as Record<string, Record<string, unknown>>).flatMap(
      ([name, state]) => {
        const at = `${path}.States.${name}`;
        const { Iterator: iterator, ItemProcessor: processor, Branches: branches, ...rest } = state;
        return [
          `${at} ${JSON.stringify(sorted(rest))}`,
          ...[iterator, processor]
            .filter((inner) => inner !== undefined)
            .flatMap((inner) =>
              definitionLines(
                inner as Record<string, unknown>,
                `${at}.${inner === iterator ? "Iterator" : "ItemProcessor"}`,
              ),
            ),
          ...listed(branches).flatMap((branch, i) =>
            definitionLines(branch as Record<string, unknown>, `${at}.Branches[${i}]`),
          ),
        ];
      },
    );
  });
}

/** A parsed value with its object keys sorted. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

interface Scan {
  /** What the scan can't read, or doesn't allow whatever the snapshot says. */
  problems: string[];
  /** Each line for the snapshot, sorted. */
  keys: string[];
}

/**
 * Every resource's settings, as lines for the snapshot, with imports read as the values they
 * import:
 * - each statement of a role's identity and trust policies, held by the role;
 * - each statement of any other policy document (a key, bucket or queue policy...), held by the
 *   resource and its property;
 * - each other property, whole, but those `UNPINNED` lists;
 * - each attribute in `PINNED_ATTRIBUTES`, a condition with the expression it names.
 *
 * And every problem, failing closed:
 * - a resource type that isn't in `SCANNED` or `OTHER_TYPES`, or a `Transform` or
 *   `Fn::Transform` anywhere;
 * - an attribute it doesn't know, `Properties` that aren't a plain object, and a condition on IAM;
 * - a statement or value it doesn't recognise, and a managed policy outside its allow-list;
 * - an import that no stack of the app exports;
 * - a role or instance profile that isn't one in the templates (a literal ARN, an import);
 * - outside IAM, and in any output, a role ARN written out; and outside IAM, an import of what
 *   is, or refers to, a role or instance profile;
 * - a policy attached to anything but roles in the templates;
 * - a custom resource whose handler isn't a Lambda in the templates.
 */
function scan(templates: Templates): Scan {
  const problems: string[] = [];
  const keys: string[] = [];
  // Each masked asset hash, with the properties that hold it.
  const hashes = new Map<string, string[]>();
  // Each asset by hash, as its manifest names it, and the migrations directory's hash, named
  // when the migrations resource holds it.
  const assets = new Map<string, string>();
  // The reviewer's and the coworker's: each stack's migrations resource holds its own.
  const migrationsHashes = new Set([
    hashDirectory(MIGRATIONS_DIR),
    hashDirectory(COWORKER_MIGRATIONS_DIR),
  ]);
  for (const { assets: listedAssets } of Object.values(templates)) {
    for (const [hash, name] of Object.entries(listedAssets ?? {}).sort(([, a], [, b]) =>
      a.localeCompare(b),
    )) {
      if (!assets.has(hash)) assets.set(hash, name);
    }
  }
  // Each export of the app: where it is, and its value as the lines write it.
  const exported = new Map<unknown, { stack: string; value: unknown }>();
  const resolved = new Map<string, string | undefined>();
  for (const [stack, { Resources: resources, Outputs: outputs, env }] of Object.entries(
    templates,
  )) {
    for (const [name, output] of Object.entries(outputs ?? {})) {
      if (writesRoleArn(output.Value)) {
        problems.push(`${stack}/${name} (output): a role ARN written out`);
      }
      const exportName = output.Export?.Name;
      if (exportName === undefined) continue;
      exported.set(exportName, { stack, value: output.Value });
      // What it refers to, named by its stack, as no other stack holds it.
      const text = canonical(output.Value, env)?.replace(/⟪(Ref|GetAtt):/g, `⟪$1:${stack}/`);
      if (text === undefined) problems.push(`${stack}/${name} (output): an export it can't read`);
      if (typeof exportName === "string") resolved.set(exportName, text);
      if (targets(output.Value).some((id) => pick(resources, id) === undefined)) {
        problems.push(`${stack}/${name} (output): a reference to what the template doesn't hold`);
      }
    }
  }
  for (const [stack, template] of Object.entries(templates)) {
    const { Resources: resources, Transform, Conditions: conditions, env } = template;
    if (Transform !== undefined) problems.push(`${stack}: a Transform, which changes the template`);
    if (JSON.stringify(template).includes('"Fn::Transform"')) {
      problems.push(`${stack}: an Fn::Transform, which changes the template`);
    }
    // § marks a masked hash in a line, so no value may hold one, split or whole.
    if (JSON.stringify(template).includes("§")) {
      problems.push(`${stack}: a value holding §, which marks a hash`);
    }
    const context = { env, exports: resolved };
    // The template's other sections, an entry a line: what a parameter, mapping, condition or
    // rule says decides what `Ref`, `Fn::FindInMap`, `Fn::If` and `Condition` read.
    for (const section of ["Parameters", "Mappings", "Conditions", "Rules"] as const) {
      for (const [name, value] of Object.entries(template[section] ?? {})) {
        const shape = render(value, `${section}/${name}`, context, () =>
          problems.push(`${stack} ${section}/${name}: a policy in it`),
        );
        if (shape === undefined)
          problems.push(`${stack} ${section}/${name}: a value it can't read`);
        else keys.push(`${stack} ${section}/${name} ${JSON.stringify(shape)}`);
      }
    }
    // A parameter without a default is whatever the deployer passes.
    for (const name of new Set(refs(template))) {
      const parameter = pick(template.Parameters, name) as { Default?: unknown } | undefined;
      if (parameter !== undefined && parameter.Default === undefined) {
        problems.push(`${stack}: a parameter without a default: ${name}`);
      }
    }
    for (const [id, resource] of Object.entries(resources)) {
      const holder = `${stack}/${id}`;
      const problem = (text: string) => problems.push(`${holder} (${resource.Type}): ${text}`);
      const isIam = resource.Type.startsWith("AWS::IAM::");
      if (!KNOWN_TYPES.has(resource.Type)) problem("a type the scan doesn't know");
      for (const [attribute, value] of Object.entries(resource)) {
        if (attribute === "Type" || attribute === "Properties") continue;
        if (Object.hasOwn(UNPINNED_ATTRIBUTES, attribute)) continue;
        if (!PINNED_ATTRIBUTES.includes(attribute)) {
          problem(`an attribute the scan doesn't know: ${attribute}`);
          continue;
        }
        if (attribute === "Condition" && isIam) problem("a condition on IAM");
        // A condition reads as the expression it names.
        const named =
          attribute === "Condition" ? { [String(value)]: pick(conditions, String(value)) } : value;
        const shape = render(named, attribute, context, () => problem(`a policy in ${attribute}`));
        if (shape === undefined) problem(`a value it can't read in ${attribute}`);
        else keys.push(`${holder} ${attribute} ${JSON.stringify(shape)}`);
      }
      const raw: unknown = resource.Properties ?? {};
      if (raw === null || typeof raw !== "object" || Array.isArray(raw) || isIntrinsic(raw)) {
        problem("Properties that aren't a plain object");
        continue;
      }
      const props = raw as Record<string, unknown>;
      const scanned = pick(SCANNED, resource.Type);
      for (const { value, type } of references(
        props,
        // A Lambda function's environment variables are named by whoever wrote the function.
        (path) => resource.Type === "AWS::Lambda::Function" && path === "Environment.Variables",
      )) {
        if (pick(resources, target(value) ?? "")?.Type !== type) {
          problem(`not a ${type} in the templates: ${JSON.stringify(value)}`);
        }
      }
      for (const name of imports(props)) {
        const source = exported.get(name);
        if (source === undefined) {
          problem(`an import no stack of the app exports: ${JSON.stringify(name)}`);
          continue;
        }
        const from = pick(templates, source.stack)?.Resources ?? {};
        const isRole = targets(source.value).some((ref) =>
          /^AWS::IAM::(Role|InstanceProfile)$/.test(pick(from, ref)?.Type ?? ""),
        );
        if (!isIam && isRole) {
          problem(`an import of a role or instance profile: ${JSON.stringify(name)}`);
        }
      }
      if (!isIam && writesRoleArn(props)) problem("a role ARN written out");
      if (resource.Type.startsWith("Custom::") || resource.Type.endsWith("::CustomResource")) {
        const token: unknown = props.ServiceToken;
        const handler = "Fn::GetAtt" in Object(token) ? target(token) : undefined;
        if (pick(resources, handler ?? "")?.Type !== "AWS::Lambda::Function") {
          problem("a custom resource whose handler isn't a Lambda in the templates");
        }
      }
      // A document's statements, each a line held by `held`. A problem in a document that
      // several holders share is reported once.
      const reported = new Set<string>();
      const addStatements = (held: string, document: unknown) => {
        const statements = statementsOf(document);
        const report = (text: string) => {
          if (!reported.has(text)) problem(text);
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
          const key = statementKey(held, statement, (value) => canonical(value, env, resolved));
          if (key === undefined) {
            report(`an unrecognised value: ${JSON.stringify(statement)}`);
            continue;
          }
          const textual = statementTextProblem(key.slice(held.length));
          if (textual === undefined) keys.push(key);
          else report(textual);
        }
      };
      const unpinned = { ...UNPINNED["*"], ...pick(UNPINNED, resource.Type) };
      const masked = maskAssets(resource.Type, id, props, env, (hash, key) => {
        hashes.set(hash, [...(hashes.get(hash) ?? []), `${holder} ${key}`]);
        if (key === "migrationsHash" && migrationsHashes.has(hash) && !assets.has(hash)) {
          assets.set(hash, `${stack}/migrations directory`);
        }
      });
      for (const [key, value] of Object.entries(masked)) {
        if (Object.hasOwn(unpinned, key) || scanned?.documents.includes(key)) continue;
        if (resource.Type === "AWS::StepFunctions::StateMachine" && key === "DefinitionString") {
          const text = canonical(value, env, resolved);
          let definition: unknown;
          try {
            definition = JSON.parse(text ?? "");
          } catch {
            definition = undefined;
          }
          if (definition === null || typeof definition !== "object") {
            problem("a state machine definition it can't read");
          } else {
            keys.push(
              ...definitionLines(definition as Record<string, unknown>, `${holder} ${key}`),
            );
          }
          continue;
        }
        const shape = render(value, key, context, (path, document) =>
          addStatements(`${holder} ${path}`, document),
        );
        if (shape === undefined) problem(`a value it can't read in ${key}`);
        else if (shape !== intrinsic("Statements")) {
          keys.push(`${holder} ${key} ${JSON.stringify(shape)}`);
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
        for (const role of holders) {
          // Who may assume a role reads apart from what the role may do.
          addStatements(`${stack}/${role ?? ""}${trust ? " trust" : ""}`, document);
        }
      }
      for (const arn of listed(props.ManagedPolicyArns)) {
        const name = canonical(arn, env)?.match(/^arn:⟪Partition⟫:iam::aws:policy\/(.+)$/)?.[1];
        if (!ALLOWED_MANAGED_POLICIES.has(name ?? "")) {
          problem(`a managed policy not on the allow-list: ${JSON.stringify(arn)}`);
        }
      }
    }
  }
  // Each hash reads as the asset it is, so any holder given another's asset shows. A hash no
  // manifest lists is code nobody can review.
  for (const [hash, holders] of hashes) {
    if (!assets.has(hash)) {
      problems.push(`${holders.sort().join(", ")}: an asset hash no asset manifest lists`);
    }
  }
  // Only a hash `maskAssets` masked and a manifest lists is labelled. Any other § is a problem
  // above, so the scan fails whatever the line reads.
  const labelled = keys.map((key) =>
    key.replace(/§([0-9a-f]{64})§/g, (mark, hash: string) => {
      const name = hashes.has(hash) ? assets.get(hash) : undefined;
      return name === undefined ? mark : intrinsic(`Asset:${name}`);
    }),
  );
  return { problems, keys: labelled.sort() };
}

/**
 * Every `Ref` in a value, at any depth, and every variable an `Fn::Sub` reads from outside it:
 * `${Name}` or `${Name.Attribute}` as `Name`, but not a `${!Literal}` or a name its own map sets.
 */
function refs(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(refs);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]): string[] => {
    if (key === "Ref" && typeof inner === "string") return [inner];
    if (key !== "Fn::Sub") return refs(inner);
    const [body, locals] = Array.isArray(inner) ? inner : [inner, {}];
    const own = locals !== null && typeof locals === "object" ? Object.keys(locals) : [];
    const variables =
      typeof body === "string"
        ? [...body.matchAll(/\$\{(?!!)([^}.]+)[^}]*\}/g)].map(([, name]) => name ?? "")
        : refs(body);
    return [...variables.filter((name) => !own.includes(name)), ...refs(locals)];
  });
}

const TAGS =
  "a condition or policy variable on a resource's or principal's tags, which the snapshot leaves out";

/**
 * Why a statement's line, as `statementKey` writes it, can't be allowed, or undefined when it
 * can. It reads the text the snapshot holds, where `canonical` has evaluated every function of
 * plain text (`Fn::Join`, `Fn::Split`, `Fn::Select`, `Fn::Sub`, `Fn::Base64`), and reads it
 * again with each reference left taken out, so no pattern can be split across parts.
 */
function statementTextProblem(text: string): string | undefined {
  // Read as written, and with each intrinsic left (a reference) taken out, so no pattern can
  // straddle one.
  let bare = text;
  while (/⟪[^⟪⟫]*⟫/.test(bare)) bare = bare.replace(/⟪[^⟪⟫]*⟫/g, "");
  const either = (pattern: RegExp) => pattern.test(text) || pattern.test(bare);
  if (either(/\$\{[^}]*(Resource|Principal)Tag\//i)) return TAGS;
  // What a dynamic reference resolves to is read at deploy time, not from the templates.
  if (either(/\{\{resolve:/)) return "a dynamic reference";
  return undefined;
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
  // Tags aren't in the snapshot, so no statement may turn on a resource's or principal's.
  const conditionKeys = Object.values(
    (statement.Condition ?? {}) as Record<string, object>,
  ).flatMap((test) => Object.keys(test ?? {}));
  if (conditionKeys.some((key) => /(Resource|Principal)Tag\//i.test(key))) return TAGS;
  // A parameter, or anything else the template doesn't hold, is set at deploy time.
  const outside = refs(statement).filter(
    (ref) => pick(PSEUDO, ref) === undefined && !Object.hasOwn(resources, ref),
  );
  if (outside.length > 0)
    return `a reference to what the template doesn't hold: ${outside.join(", ")}`;
  return undefined;
}

/** The snapshots, one per config shape, next to this file. */
const SNAPSHOTS = join(dirname(fileURLToPath(import.meta.url)), "__snapshots__");
const snapshotPath = (name: string) => join(SNAPSHOTS, `iam-${name}.txt`);
const HEADER = (name: string) =>
  [
    `# Every resource setting the ${name} config deploys, from lib/verify-runs.test.ts.`,
    "# One line each:",
    "# - a policy statement, after the role holding it (stack/logical ID, then `trust` for its",
    "#   trust policy), or after the resource and property holding any other policy document;",
    "# - any other property, whole, after its resource, but the few `UNPINNED` lists;",
    "# - a state machine's definition, a line per state;",
    "# - a condition, deletion or update policy, after its resource;",
    "# - each parameter, mapping, condition and rule, after its stack.",
    "# Imports read as the values they import, the stack's region and account as ⟪Region⟫ and",
    "# ⟪Account⟫, and an asset's hash, where CDK writes one, as ⟪Asset:<stack>/<its name>⟫,",
    "# as the stack's asset manifest names it; the migrations directory's hash as",
    "# ⟪Asset:<stack>/migrations directory⟫.",
    "# A diff here is a change to what's deployed:",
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

/**
 * Every template as JSON, with asset hashes and the like left as they are. The asset manifests
 * are left out: they list each template's own hash, which any change to a template changes.
 */
const text = (templates: Templates) =>
  JSON.stringify(Object.values(templates).map(({ assets: _assets, ...template }) => template));

/** Whether a logical ID or output name is the verify runner's (NIC-1321). */
const isRunnerPart = (name: string) => name.includes("Verify");

/** The templates without the verify runner's resources and outputs. */
function withoutRunner(templates: Templates): Templates {
  const keep = <T>(entries: Record<string, T> | undefined) =>
    entries === undefined
      ? undefined
      : Object.fromEntries(Object.entries(entries).filter(([name]) => !isRunnerPart(name)));
  return Object.fromEntries(
    Object.entries(templates).map(([stack, template]) => [
      stack,
      {
        ...template,
        Resources: keep(template.Resources) ?? {},
        ...(template.Outputs === undefined ? {} : { Outputs: keep(template.Outputs) }),
      },
    ]),
  );
}

/** Each stack's runner resources and outputs, by name without CDK's hash suffix. */
function runnerParts(templates: Templates): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(templates).flatMap(([stack, template]) => {
      const names = [
        ...Object.keys(template.Resources),
        ...Object.keys(template.Outputs ?? {}),
      ].filter(isRunnerPart);
      return names.length === 0
        ? []
        : [[stack, names.map((name) => name.replace(/[0-9A-F]{8}$/, ""))]];
    }),
  );
}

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
  it("off: neither the conversation Lambda, the control task nor the dashboard has a policy", () => {
    // enabled: false gives no policy (packages/config), which is all the stacks read.
    expect(conversationEnv(off)).not.toHaveProperty(VERIFY_RUNS_ENV);
    expect(controlEnv(off)).not.toHaveProperty(VERIFY_RUNS_ENV);
    expect(dashboardEnv(off)).not.toHaveProperty(VERIFY_RUNS_ENV);
  });

  it("allowAfterReview: only its two variables are added, and no permission or resource (NIC-1987)", () => {
    const explicitlyOff = synth(
      parseDeployConfig({ ...base, verify: { ...verify, allowAfterReview: false } }),
    );
    expect(text(explicitlyOff)).toBe(text(on));
    const allowed = synth(
      parseDeployConfig({ ...base, verify: { ...verify, allowAfterReview: true } }),
    );
    expect(conversationEnv(allowed)).toEqual({
      ...conversationEnv(on),
      [VERIFY_AFTER_REVIEW_ENV]: "true",
    });
    expect(queueSteps(stateMachine(on, "Review"))).toEqual([]);
    const [[step, url] = [], ...others] = queueSteps(stateMachine(allowed, "Review"));
    expect([step, others]).toEqual(["Post", []]);
    // The queue the verify workflow's finish steps have, which the control task role may send to.
    const finish = queueSteps(stateMachine(on, "VerifyWorkflow"));
    expect(finish.length).toBeGreaterThan(0);
    for (const [, finishUrl] of finish) expect(finishUrl).toBe(url);
    const definition = (templates: Templates) =>
      JSON.stringify(stateMachine(templates, "Review").Properties?.DefinitionString);
    const without = text(allowed)
      .replace(`,${JSON.stringify(VERIFY_AFTER_REVIEW_ENV)}:"true"`, "")
      .replace(definition(allowed), () => definition(on));
    // As objects: one of a stack's exports is made earlier, so its outputs are in another order.
    expect(JSON.parse(without)).toEqual(JSON.parse(text(on)));
  });

  it("on: the conversation Lambda gets the policy, the control task its repositories, the runner its own resources, and nothing else changes", () => {
    const env = conversationEnv(on);
    expect(readVerifyRunsEnv(String(env[VERIFY_RUNS_ENV]), String(env[VERIFY_IMAGES_ENV]))).toEqual(
      { repos, hosts, images: ["node24", "python312"] },
    );
    // And the verify workflow to start (NIC-1357).
    expect(env.VERIFY_STATE_MACHINE_ARN).toEqual({
      Ref: expect.stringMatching(/^VerifyWorkflowStateMachine[0-9A-F]{8}$/),
    });
    const rest = Object.fromEntries(
      Object.entries(env).filter(
        ([key]) =>
          key !== VERIFY_RUNS_ENV &&
          key !== VERIFY_IMAGES_ENV &&
          key !== "VERIFY_STATE_MACHINE_ARN",
      ),
    );
    expect(rest).toEqual(conversationEnv(off));
    // The control task asks the planner for scenarios only for these (NIC-1356): no hosts.
    const control = controlEnv(on);
    expect(readVerifyRunsEnv(String(control[VERIFY_RUNS_ENV]))).toEqual({
      repos,
      hosts: [],
      images: [],
    });
    // The dashboard manages these repositories' environments (NIC-1875): no hosts either.
    const dashboard = dashboardEnv(on);
    expect(dashboard[VERIFY_RUNS_ENV]).toBe(control[VERIFY_RUNS_ENV]);
    // Apart from those variables, the runner's and its workflow's own resources and outputs, and
    // the dashboard's verify environments policy, every stack is the same as with verify runs off.
    const withoutPolicy = text(withoutRunner(on))
      .replace(
        `,${JSON.stringify(VERIFY_RUNS_ENV)}:${JSON.stringify(String(env[VERIFY_RUNS_ENV]))}`,
        "",
      )
      .replace(`,${JSON.stringify(VERIFY_IMAGES_ENV)}:"node24,python312"`, "")
      .replace(`,"VERIFY_STATE_MACHINE_ARN":${JSON.stringify(env.VERIFY_STATE_MACHINE_ARN)}`, "")
      .replace(
        `,${JSON.stringify({ Name: VERIFY_RUNS_ENV, Value: String(control[VERIFY_RUNS_ENV]) })}`,
        "",
      )
      .replace(
        `,${JSON.stringify(VERIFY_RUNS_ENV)}:${JSON.stringify(String(dashboard[VERIFY_RUNS_ENV]))}`,
        "",
      );
    expect(withoutPolicy).toBe(text(off));
    expect(runnerParts(on)).toEqual({
      "Lgtmoose-Dashboard": ["VerifyEnvironmentsPolicy"],
      "Lgtmoose-Network": expect.arrayContaining([
        "VerifyRunnerSg",
        "VerifyProxySg",
        "VerifySetupSg",
        "VerifySetupProxySg",
      ]),
      "Lgtmoose-Proxy": expect.arrayContaining([
        "VerifyTask",
        "VerifyService",
        "VerifyProxyUrl",
        "VerifySetupTask",
        "VerifySetupService",
        "VerifySetupProxyUrl",
      ]),
      "Lgtmoose-Workflow": expect.arrayContaining([
        "VerifyRunImageCache",
        "VerifyRunTasknode24",
        "VerifyRunTaskpython312",
        "VerifyRunExecutionRole",
        "VerifyRunTaskDefinitionArns",
        "VerifyRunnerSecurityGroupId",
        "VerifySetupTasknode24",
        "VerifySetupTaskpython312",
        "VerifySetupExecutionRole",
        "VerifySetupTaskDefinitionArns",
        "VerifySetupSecurityGroupId",
        "VerifyWorkflowStartRunnerPolicy",
        "VerifyWorkflowStateMachine",
        "VerifyWorkflowControlPolicy",
        "VerifyStartPolicy",
      ]),
    });
  });

  it.each(ALL)(
    "%s: lets only the control task read verify environments, and the dashboard only write them",
    (shape) => {
      const templates = shapes[shape];
      // Every statement as the snapshot holds it, by its role (`stack/logical ID`).
      const statements = scan(templates).keys.flatMap((key) => {
        const [, holder, json] = /^(\S+) (\{".*)$/.exec(key) ?? [];
        if (holder === undefined || json === undefined) return [];
        const statement = JSON.parse(json) as Statement;
        if (statement.Effect === undefined) return [];
        return [{ role: holder.replace(/[0-9A-F]{8}$/, ""), statement }];
      });
      // A statement's patterns as IAM matches them: `*` any run of characters, `?` one.
      const matches = (patterns: unknown, value: string, ignoreCase = false) =>
        listed(patterns).some((pattern) =>
          new RegExp(
            `^${String(pattern)
              .replace(/[.+^${}()|[\]\\]/g, "\\$&")
              .replace(/\*/g, ".*")
              .replace(/\?/g, ".")}$`,
            ignoreCase ? "i" : "",
          ).test(value),
        );
      // A verify environment's ARN, with the partition as the snapshot writes it and as each
      // partition's literal (NIC-1883): the snapshot only reads the stack's own region and account
      // as text as pseudo parameters, so a grant written `arn:aws:...` keeps its partition.
      const environments = [PSEUDO["AWS::Partition"], "aws", "aws-cn", "aws-us-gov"].map(
        (partition) =>
          secret("lgtmoose/verify/acme/app/staging-AbCdEf").replace(
            /^arn:[^:]*:/,
            `arn:${partition}:`,
          ),
      );
      const covers = (statement: Statement, action: string) =>
        (statement.NotAction === undefined
          ? matches(statement.Action, action, true)
          : !matches(statement.NotAction, action, true)) &&
        environments.some((environment) =>
          statement.NotResource === undefined
            ? matches(statement.Resource, environment)
            : !matches(statement.NotResource, environment),
        );
      // Prepare reads the run's environment (NIC-1398), and the planner describes it for its
      // sign-in names (NIC-1874); no runner role, task role or the dashboard reads one.
      const readers = statements.filter(
        ({ statement }) => statement.Effect === "Allow" && covers(statement, get),
      );
      expect(readers.map(({ role }) => role)).toEqual(["Lgtmoose-Workflow/ControlTaskTaskRole"]);
      expect(readers[0]?.statement).toEqual({
        Action: ["secretsmanager:DescribeSecret", get],
        Effect: "Allow",
        Resource: secret("lgtmoose/verify/*"),
      });
      expect(
        statements.filter(
          ({ statement }) =>
            statement.Effect === "Allow" && covers(statement, "secretsmanager:BatchGetSecretValue"),
        ),
      ).toEqual([]);
      // The dashboard writes them (NIC-1875), and is denied reading them whatever else grants it.
      const dashboard = statements
        .filter(({ role }) => role === "Lgtmoose-Dashboard/DashboardApiFunctionServiceRole")
        .map(({ statement }) => statement);
      expect(
        dashboard.filter((statement) => statement.Effect === "Deny" && covers(statement, get)),
      ).toEqual([{ Action: get, Effect: "Deny", Resource: secret("lgtmoose/verify/*") }]);
      // Nothing else holds a statement on verify environments.
      expect(
        [
          ...new Set(
            statements
              .filter(({ statement }) => JSON.stringify(statement).includes("lgtmoose/verify"))
              .map(({ role }) => role),
          ),
        ].sort(),
      ).toEqual([
        "Lgtmoose-Dashboard/DashboardApiFunctionServiceRole",
        "Lgtmoose-Workflow/ControlTaskTaskRole",
      ]);
      // The control task's statement (NIC-1398), which also describes them for the planner's
      // sign-in names (NIC-1874), in the verify workflow's policy on the control task's role.
      const reading = statementsIn(templates).filter(
        ({ id, statement }) =>
          id.startsWith("VerifyWorkflowControlPolicy") &&
          JSON.stringify(statement.Resource ?? null).includes(":secret:lgtmoose/verify"),
      );
      expect(reading).toHaveLength(1);
      const [{ statement } = { statement: undefined }] = reading;
      expect(statement).toMatchObject({
        Action: ["secretsmanager:DescribeSecret", get],
        Effect: "Allow",
      });
      expect(JSON.stringify(statement?.Resource)).toMatch(
        new RegExp(`:secretsmanager:[a-z0-9-]+:${ACCOUNT}:secret:lgtmoose/verify/\\*"\\]\\]\\}$`),
      );
      const policy = templates["Lgtmoose-Workflow"]?.Resources[reading[0]?.id ?? ""];
      expect(JSON.stringify(policy?.Properties?.Roles)).toContain("ControlTaskTaskRole");
      // The same policy reads the environments' settings (NIC-1910), under the verify prefix in
      // SSM only, and lists secrets to find secret variables by name, never reading a value.
      const control = statementsIn(templates)
        .filter(({ id }) => id === reading[0]?.id)
        .map(({ statement }) => statement);
      const settings = control.filter((s) => JSON.stringify(s.Action).includes("ssm:"));
      expect(settings).toHaveLength(1);
      expect(settings[0]).toMatchObject({ Action: "ssm:GetParametersByPath", Effect: "Allow" });
      expect(JSON.stringify(settings[0]?.Resource)).toMatch(
        new RegExp(`:ssm:[a-z0-9-]+:${ACCOUNT}:parameter/lgtmoose/verify/\\*"\\]\\]\\}$`),
      );
      expect(control).toContainEqual({
        Action: "secretsmanager:ListSecrets",
        Effect: "Allow",
        Resource: "*",
      });
    },
  );

  it("matches each IAM snapshot", async () => {
    const all = text(on);
    // Once for the conversation Lambda, once for the verify proxy's allowlist.
    expect(all.split(HOST).length - 1).toBe(2);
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
    const second = after(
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
    );
    expect(second.removed).toEqual([
      expect.stringContaining("⟪Ref:DatabaseSecretAttachmentE5D1B020⟫"),
    ]);
    expect(second.added).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^Lgtmoose-Data\/MigrateFunctionServiceRole.*⟪Ref:DatabaseSecretAttachment0BADF00D⟫/,
        ),
      ]),
    );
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

  it("pins every setting: what each resource runs as, policies, ACLs, imports and conditions", () => {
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
          /^Lgtmoose-Workflow\/ConversationFunction[0-9A-F]+ Role "⟪GetAtt:ReviewBrokerFunctionServiceRole6DA21248\.Arn⟫"$/,
        ),
      ],
      removed: [expect.stringContaining('Role "⟪GetAtt:ConversationFunctionServiceRole')],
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
      expect.stringMatching(/ManagedPolicyArns .*AWSLambdaVPCAccessExecutionRole/),
      'Lgtmoose-Api/GatewayFunctionServiceRoleF00C07F4 PermissionsBoundary "arn:⟪Partition⟫:iam::aws:policy/AdministratorAccess"',
    ]);
    // The artifacts bucket made public.
    expect(
      after(on, "lean", (copy) => {
        resource(copy, "Lgtmoose-Data", "Artifacts82DD59A1").AccessControl = "PublicReadWrite";
      }).added,
    ).toEqual(['Lgtmoose-Data/Artifacts82DD59A1 AccessControl "PublicReadWrite"']);
    // The export the grants on the artifacts bucket import, changed to every resource.
    for (const value of ["*", "arn:aws:s3:::*"]) {
      const widened = after(on, "lean", (copy) => {
        const output = Object.values(copy["Lgtmoose-Data"]?.Outputs ?? {}).find(({ Export }) =>
          String(Export?.Name).includes("Artifacts82DD59A1Arn"),
        );
        if (output === undefined) throw new Error("no artifacts export");
        output.Value = value;
      });
      expect(widened.added.length, value).toBeGreaterThan(0);
      expect(widened.added.join("\n"), value).toContain(`"Resource":${JSON.stringify(value)}`);
    }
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
    // Any type: a log group's policy and a Lambda permission's settings go in; a role named by
    // name must be one in the templates; a value it can't read fails.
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
          Properties: { RedrivePolicy: { deadLetterTargetArn: "⟪Ref:Queue⟫" } },
        },
      }),
    );
    expect(found.keys).toEqual([
      'Lgtmoose-Workflow/Domain DomainIAMRoleName "admin"',
      'Lgtmoose-Workflow/Invoke Action "lambda:InvokeFunction"',
      'Lgtmoose-Workflow/Invoke FunctionName "f"',
      'Lgtmoose-Workflow/Invoke Principal "*"',
      'Lgtmoose-Workflow/Logs ResourcePolicyDocument {"Action":"logs:PutLogEvents","Effect":"Allow","Principal":"*","Resource":"*"}',
    ]);
    expect(found.problems).toEqual([
      expect.stringContaining(
        'Domain (AWS::SQS::Queue): not a AWS::IAM::Role in the templates: "admin"',
      ),
      expect.stringContaining("Odd (AWS::SQS::Queue): a value it can't read in RedrivePolicy"),
    ]);
    // A property named as what an object inherits is pinned like any other.
    expect(
      scan(template({ Q: { Type: "AWS::SQS::Queue", Properties: { constructor: "x" } } })).keys,
    ).toEqual(['Lgtmoose-Workflow/Q constructor "x"']);
  });

  it("fails on a condition on IAM, a transform, and an import from outside the app", () => {
    // The control task's policy, deployed only when a condition holds.
    const conditional = structuredClone(on);
    const workflow = conditional["Lgtmoose-Workflow"];
    const policy = Object.entries(workflow?.Resources ?? {}).find(([id]) =>
      id.startsWith("ControlTaskTaskRoleDefaultPolicy"),
    )?.[1];
    if (workflow === undefined || policy === undefined) throw new Error("no control policy");
    workflow.Conditions = { Never: { "Fn::Equals": ["a", "b"] } };
    policy.Condition = "Never";
    expect(scan(conditional).problems).toEqual([expect.stringContaining("a condition on IAM")]);
    // A policy whose properties a macro writes at deploy time.
    const transformed = template({
      Holder: { Type: "AWS::IAM::Role", Properties: {} },
      Grant: {
        Type: "AWS::IAM::Policy",
        Properties: { "Fn::Transform": { Name: "Macro", Parameters: {} } } as Record<
          string,
          unknown
        >,
      },
    });
    expect(scan(transformed).problems).toEqual([
      expect.stringContaining("an Fn::Transform"),
      expect.stringContaining("Properties that aren't a plain object"),
    ]);
    // A role's grant on an import no stack of the app exports.
    expect(
      scan(
        changed(
          on,
          (s) => says(s, "github-webhook-secret"),
          (s) => {
            s.Resource = { "Fn::ImportValue": "Elsewhere" };
          },
        ),
      ).problems,
    ).toEqual([expect.stringContaining('an import no stack of the app exports: "Elsewhere"')]);
  });

  it("pins code, asset hashes by asset, template sections and each state", () => {
    const after = (templates: Templates, name: string, change: (copy: Templates) => void) => {
      const copy = structuredClone(templates);
      change(copy);
      return diff(copy, name);
    };
    const props = (copy: Templates, stack: string, id: string) => {
      const found = copy[stack]?.Resources[id]?.Properties;
      if (found === undefined) throw new Error(`no ${stack}/${id}`);
      return found;
    };
    const gateway = (copy: Templates) => props(copy, "Lgtmoose-Api", "GatewayFunctionA7138035");
    // A function's code from another bucket, or inline; a layer's from another bucket.
    for (const code of [
      { S3Bucket: "elsewhere", S3Key: "x.zip" },
      { ZipFile: "exports.handler = 1" },
    ]) {
      const found = after(on, "lean", (copy) => {
        gateway(copy).Code = code;
      });
      expect(found.added, JSON.stringify(code)).toEqual([
        `Lgtmoose-Api/GatewayFunctionA7138035 Code ${JSON.stringify(code)}`,
      ]);
      expect(found.removed, JSON.stringify(code)).toHaveLength(1);
    }
    expect(
      after(on, "lean", (copy) => {
        const layer = props(copy, "Lgtmoose-Dashboard", "SiteDeploymentAwsCliLayerADBDEF4E");
        (layer.Content as Record<string, unknown>).S3Bucket = "elsewhere";
      }).added,
    ).toEqual([expect.stringMatching(/SiteDeploymentAwsCliLayerADBDEF4E Content .*"elsewhere"/)]);
    // Two functions trading bundles, and two tasks trading images: each hash reads as its asset.
    const code = (copy: Templates, stack: string, id: string) =>
      props(copy, stack, id).Code as { S3Key: unknown };
    const traded = after(on, "lean", (copy) => {
      const one = code(copy, "Lgtmoose-Api", "GatewayFunctionA7138035");
      const other = code(copy, "Lgtmoose-Workflow", "ConversationFunction7337ABEA");
      [one.S3Key, other.S3Key] = [other.S3Key, one.S3Key];
    });
    expect(traded.added.sort()).toEqual([
      expect.stringMatching(
        /^Lgtmoose-Api\/GatewayFunctionA7138035 Code .*⟪Asset:Lgtmoose-Workflow\/ConversationFunction\/Code⟫/,
      ),
      expect.stringMatching(
        /^Lgtmoose-Workflow\/ConversationFunction7337ABEA Code .*⟪Asset:Lgtmoose-Api\/GatewayFunction\/Code⟫/,
      ),
    ]);
    expect(traded.removed).toHaveLength(2);
    const image = (copy: Templates, id: string) =>
      (props(copy, "Lgtmoose-Workflow", id).ContainerDefinitions as { Image: unknown }[])[0] ?? {
        Image: undefined,
      };
    const sandbox = Object.keys(on["Lgtmoose-Workflow"]?.Resources ?? {}).find((id) =>
      /^SandboxclaudeTask[0-9A-F]+$/.test(id),
    );
    if (sandbox === undefined) throw new Error("no sandbox task");
    const tasks = after(on, "lean", (copy) => {
      const one = image(copy, "ControlTask1543F403");
      const other = image(copy, sandbox);
      [one.Image, other.Image] = [other.Image, one.Image];
    });
    expect(tasks.added.sort()).toEqual([
      expect.stringMatching(
        /^Lgtmoose-Workflow\/ControlTask1543F403 ContainerDefinitions .*⟪Asset:Lgtmoose-Workflow\/Sandbox-claudeTask\/sandbox\/AssetImage⟫/,
      ),
      expect.stringMatching(
        new RegExp(
          `^Lgtmoose-Workflow/${sandbox} ContainerDefinitions .*⟪Asset:Lgtmoose-Workflow/ControlTask/control/AssetImage⟫`,
        ),
      ),
    ]);
    expect(tasks.removed).toHaveLength(2);
    // A hash no asset manifest lists fails, in code and in the migrations' hash.
    const unlisted = structuredClone(on);
    code(unlisted, "Lgtmoose-Api", "GatewayFunctionA7138035").S3Key = `${"c".repeat(64)}.zip`;
    props(unlisted, "Lgtmoose-Data", "Migrations").migrationsHash = "d".repeat(64);
    expect(scan(unlisted).problems.sort()).toEqual([
      "Lgtmoose-Api/GatewayFunctionA7138035 Code: an asset hash no asset manifest lists",
      "Lgtmoose-Data/Migrations migrationsHash: an asset hash no asset manifest lists",
    ]);
    // The migrations' hash is masked on the migrations resource only, and a bucket deployment's
    // keys only from the asset bucket.
    const hash = props(on, "Lgtmoose-Data", "Migrations").migrationsHash as string;
    expect(
      after(on, "lean", (copy) => {
        props(copy, "Lgtmoose-Data", "Artifacts82DD59A1").migrationsHash = hash;
      }).added,
    ).toEqual([`Lgtmoose-Data/Artifacts82DD59A1 migrationsHash "${hash}"`]);
    const copied = after(on, "lean", (copy) => {
      const data = copy["Lgtmoose-Data"];
      const migrations = data?.Resources.Migrations;
      if (data === undefined || migrations === undefined) throw new Error("no migrations");
      data.Resources.Copied = structuredClone(migrations);
    }).added;
    expect(copied).toContain(`Lgtmoose-Data/Copied migrationsHash "${hash}"`);
    // The migrations resource as another type, or run by another handler.
    for (const change of [
      (migrations: Resources[string]) => {
        migrations.Type = "Custom::LogRetention";
      },
      (migrations: Resources[string]) => {
        (migrations.Properties as Record<string, unknown>).ServiceToken = {
          "Fn::GetAtt": ["MigrateFunction86058513", "Arn"],
        };
      },
    ]) {
      const changedMigrations = after(on, "lean", (copy) => {
        const migrations = copy["Lgtmoose-Data"]?.Resources.Migrations;
        if (migrations === undefined) throw new Error("no migrations");
        change(migrations);
      }).added;
      expect(changedMigrations).toContain(`Lgtmoose-Data/Migrations migrationsHash "${hash}"`);
    }
    const deployment = Object.entries(on["Lgtmoose-Dashboard"]?.Resources ?? {}).find(
      ([, resource]) => resource.Type === "Custom::CDKBucketDeployment",
    )?.[0];
    if (deployment === undefined) throw new Error("no bucket deployment");
    const keys = props(on, "Lgtmoose-Dashboard", deployment).SourceObjectKeys as string[];
    expect(
      after(on, "lean", (copy) => {
        props(copy, "Lgtmoose-Dashboard", deployment).SourceBucketNames = ["elsewhere"];
      }).added,
    ).toEqual(
      expect.arrayContaining([
        `Lgtmoose-Dashboard/${deployment} SourceObjectKeys ${JSON.stringify(keys)}`,
      ]),
    );
    // A value holding the hash mark, in an environment variable or a tag.
    for (const where of ["Environment", "Tags"] as const) {
      const marked = structuredClone(on);
      const gatewayProps = gateway(marked);
      const mark = `§${"e".repeat(64)}§`;
      if (where === "Tags") gatewayProps.Tags = [{ Key: "x", Value: mark }];
      else gatewayProps.Environment = { Variables: { X: mark } };
      expect(scan(marked).problems, where).toEqual([
        expect.stringContaining("a value holding §, which marks a hash"),
      ]);
    }
    // Outside any resource's properties too: a parameter's default against a condition, which
    // would read alike whichever hash each held; and a mark split across a join.
    const a = `§${"a".repeat(64)}§`;
    const flipped = structuredClone(on);
    const workflow = flipped["Lgtmoose-Workflow"];
    const conversation = workflow?.Resources.ConversationFunction7337ABEA;
    if (workflow === undefined || conversation === undefined) throw new Error("no workflow");
    workflow.Parameters = { ...workflow.Parameters, P: { Type: "String", Default: a } };
    workflow.Conditions = { C: { "Fn::Equals": [{ Ref: "P" }, `§${"b".repeat(64)}§`] } };
    conversation.Condition = "C";
    expect(scan(flipped).problems).toEqual([
      "Lgtmoose-Workflow: a value holding §, which marks a hash",
    ]);
    const split = structuredClone(on);
    gateway(split).Environment = {
      Variables: { X: { "Fn::Join": ["", ["§", "a".repeat(64), "§"]] } },
    };
    expect(scan(split).problems).toEqual(["Lgtmoose-Api: a value holding §, which marks a hash"]);
    // Nor is a mark `maskAssets` didn't make read as an asset.
    expect(scan(flipped).keys).toContain(
      `Lgtmoose-Workflow Conditions/C {"Fn::Equals":["⟪Ref:P⟫","§${"b".repeat(64)}§"]}`,
    );
    // A hash in a statement is never masked.
    const resourced = (hash: string) =>
      diff(
        changed(
          on,
          (s) => says(s, "github-webhook-secret"),
          (s) => {
            s.Resource = `arn:aws:s3:::${hash}`;
          },
        ),
        "lean",
      ).added;
    expect(resourced("a".repeat(64))).not.toEqual(resourced("b".repeat(64)));
    // The NAT instance's image parameter, changed.
    expect(
      after(on, "lean", (copy) => {
        const parameters = copy["Lgtmoose-Network"]?.Parameters ?? {};
        const name = Object.keys(parameters).find((key) => key.startsWith("SsmParameterValue"));
        if (name === undefined) throw new Error("no image parameter");
        parameters[name] = { Type: "AWS::EC2::Image::Id", Default: "ami-0123456789abcdef0" };
      }).added,
    ).toEqual([expect.stringContaining('"Default":"ami-0123456789abcdef0"')]);
    // A parameter without a default fails.
    const open = template({
      Queue: { Type: "AWS::SQS::Queue", Properties: { QueueName: { Ref: "Name" } } },
    });
    (open["Lgtmoose-Workflow"] as Templates[string]).Parameters = { Name: { Type: "String" } };
    expect(scan(open).problems).toEqual([
      expect.stringContaining("a parameter without a default: Name"),
    ]);
    // Read through Fn::Sub too, in either form, but not a name its own map sets or a literal.
    for (const [sub, problems] of [
      ["${Img}", ["a parameter without a default: Img"]],
      [["${Img}:latest", {}], ["a parameter without a default: Img"]],
      [["${Img}", { Img: "x" }], []],
      [["${X}", { X: { Ref: "Img" } }], ["a parameter without a default: Img"]],
      ["${!Img}", []],
    ] as const) {
      const subbed = structuredClone(on);
      image(subbed, "ControlTask1543F403").Image = { "Fn::Sub": sub };
      (subbed["Lgtmoose-Workflow"] as Templates[string]).Parameters = {
        ...subbed["Lgtmoose-Workflow"]?.Parameters,
        Img: { Type: "String" },
      };
      expect(scan(subbed).problems, JSON.stringify(sub)).toEqual(
        problems.map((text) => expect.stringContaining(text)),
      );
    }
    // One state's timeout changed: one line out, one in.
    const definition = after(on, "lean", (copy) => {
      const machine = props(copy, "Lgtmoose-Workflow", "ReviewStateMachineCFBDE53B");
      const text = JSON.stringify(machine.DefinitionString);
      machine.DefinitionString = JSON.parse(
        text.replace('\\"TimeoutSeconds\\":2100', '\\"TimeoutSeconds\\":2101'),
      ) as unknown;
    });
    expect(definition.added).toEqual([
      expect.stringMatching(
        /DefinitionString\.States\.Batches\.ItemProcessor\.States\.Attempt\.Branches\[0\]\.States\.Review .*"TimeoutSeconds":2101/,
      ),
    ]);
    expect(definition.removed).toHaveLength(1);
    // A resource's condition, with its expression, and its deletion policy.
    expect(
      after(on, "lean", (copy) => {
        const data = copy["Lgtmoose-Data"];
        const bucket = data?.Resources.Artifacts82DD59A1;
        if (data === undefined || bucket === undefined) throw new Error("no bucket");
        data.Conditions = { Never: { "Fn::Equals": ["a", "b"] } };
        bucket.Condition = "Never";
      }).added.sort(),
    ).toEqual([
      'Lgtmoose-Data Conditions/Never {"Fn::Equals":["a","b"]}',
      'Lgtmoose-Data/Artifacts82DD59A1 Condition {"Never":{"Fn::Equals":["a","b"]}}',
    ]);
    expect(
      after(on, "lean", (copy) => {
        const database = copy["Lgtmoose-Data"]?.Resources.DatabaseB269D8BB;
        if (database === undefined) throw new Error("no database");
        database.DeletionPolicy = "Delete";
      }),
    ).toEqual({
      added: ['Lgtmoose-Data/DatabaseB269D8BB DeletionPolicy "Delete"'],
      removed: [expect.stringContaining("Lgtmoose-Data/DatabaseB269D8BB DeletionPolicy")],
    });
    // An attribute it doesn't know.
    const hooked = structuredClone(on);
    const bucket = hooked["Lgtmoose-Data"]?.Resources.Artifacts82DD59A1;
    if (bucket === undefined) throw new Error("no bucket");
    bucket.Hooks = {};
    expect(scan(hooked).problems).toEqual([
      expect.stringContaining("an attribute the scan doesn't know: Hooks"),
    ]);
    // An export it can't read.
    const joined = structuredClone(on);
    const output = Object.values(joined["Lgtmoose-Data"]?.Outputs ?? {}).find(({ Export }) =>
      String(Export?.Name).includes("Artifacts82DD59A1Arn"),
    );
    if (output === undefined) throw new Error("no artifacts export");
    output.Value = { "Fn::Join": ["-", ["*", { "Fn::GetAtt": ["Artifacts82DD59A1", "Arn"] }]] };
    expect(scan(joined).problems).toEqual([expect.stringContaining("an export it can't read")]);
    // A statement that turns on tags, which the snapshot leaves out, by a condition key or a
    // policy variable; and one holding a dynamic reference.
    const statementWith = (change: (s: Record<string, unknown>) => void) =>
      scan(changed(on, (s) => says(s, "github-webhook-secret"), change)).problems;
    expect(
      statementWith((s) => {
        s.Condition = { StringEquals: { "aws:ResourceTag/team": "x" } };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    expect(
      statementWith((s) => {
        s.Resource = "arn:aws:s3:::${aws:PrincipalTag/team}/*";
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    expect(
      statementWith((s) => {
        s.Condition = { StringEquals: { "aws:userid": "${aws:ResourceTag/owner}" } };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    // Split across an Fn::Join, or built with Fn::Select, Fn::Split and Fn::Base64: the line
    // reads them evaluated.
    const piece = (index: number, text: string) => ({
      "Fn::Select": [index, { "Fn::Split": ["|", text] }],
    });
    expect(
      statementWith((s) => {
        s.Resource = {
          "Fn::Join": ["", ["arn:aws:s3:::", piece(0, "${aws:Principal|x"), "Tag/team}/*"]],
        };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    expect(
      statementWith((s) => {
        s.Resource = { "Fn::Join": ["", [piece(1, "x|{{reso"), "lve:ssm:/somewhere}}"]] };
      }),
    ).toEqual([expect.stringContaining("a dynamic reference")]);
    expect(
      statementWith((s) => {
        s.Condition = {
          StringEquals: {
            "aws:userid": { "Fn::Join": ["", [piece(0, "${aws:Resource|y"), "Tag/owner}"]] },
          },
        };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    // Nested: a Select of a list holding a Select of a split of a Base64's input, decoded.
    const encoded = Buffer.from("x").toString("base64");
    expect(
      statementWith((s) => {
        s.Resource = {
          "Fn::Join": [
            "",
            [
              {
                "Fn::Select": [
                  1,
                  ["a", piece(0, "${aws:PrincipalTag/team}|z"), { "Fn::Base64": "x" }],
                ],
              },
            ],
          ],
        };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    expect(canonical({ "Fn::Select": [2, ["a", "b", { "Fn::Base64": "x" }]] }, undefined)).toBe(
      encoded,
    );
    // A split of literal text and a reference can't be read: an intrinsic holds no text.
    const straddled = (head: string, tail: string) => ({
      "Fn::Join": [
        "",
        [
          {
            "Fn::Select": [
              0,
              {
                "Fn::Split": [
                  "|",
                  { "Fn::Join": ["", [`${head}|`, { "Fn::GetAtt": ["Other", "Arn"] }]] },
                ],
              },
            ],
          },
          tail,
        ],
      ],
    });
    for (const change of [
      (s: Record<string, unknown>) => {
        s.Resource = straddled("arn:aws:s3:::${aws:Princip", "alTag/team}/*");
      },
      (s: Record<string, unknown>) => {
        s.Resource = straddled("{{reso", "lve:ssm:/x}}");
      },
      (s: Record<string, unknown>) => {
        s.Condition = { StringEquals: { "aws:userid": straddled("${aws:Resou", "rceTag/o}") } };
      },
    ]) {
      expect(statementWith(change)).toEqual([expect.stringContaining("an unrecognised value")]);
    }
    // Both where the intrinsic is made, and once an import has put its value in it.
    const ofSplit = (whole: unknown) => ({ "Fn::Select": [0, { "Fn::Split": ["|", whole] }] });
    expect(marked(ofSplit({ "Fn::Join": ["", ["a|", { Ref: "X" }]] }))).toBeUndefined();
    expect(marked(ofSplit({ Ref: "X" }))).toBe("⟪Select:0:Split:|:⟪Ref:X⟫⟫");
    const imported = (value: string) =>
      canonical(ofSplit({ "Fn::ImportValue": "E" }), undefined, new Map([["E", value]]));
    expect(imported("⟪Ref:S/X⟫")).toBe("⟪Select:0:Split:|:⟪Ref:S/X⟫⟫");
    expect(imported("a|⟪Ref:S/X⟫")).toBeUndefined();
    // Literal text between two references, which the pattern alone lets through.
    expect(imported("⟪Ref:S/X⟫|a|⟪Ref:S/Y⟫")).toBeUndefined();
    // A delimiter with a mark in it.
    expect(marked({ "Fn::Select": [0, { "Fn::Split": ["⟫", { Ref: "X" }] }] })).toBeUndefined();
    // A pattern around a nested reference is read with it taken out, however deep.
    const family = {
      "Fn::Select": [
        0,
        {
          "Fn::Split": [
            ":",
            { "Fn::Select": [1, { "Fn::Split": ["/", { Ref: "GatewayFunctionA7138035" }] }] },
          ],
        },
      ],
    };
    expect(
      statementWith((s) => {
        s.Resource = { "Fn::Join": ["", ["arn:aws:s3:::${aws:Princip", family, "alTag/t}"]] };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    // An escaped variable is the variable at deploy time.
    expect(
      statementWith((s) => {
        s.Resource = { "Fn::Sub": "arn:aws:s3:::${!aws:PrincipalTag/team}/*" };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    // Each function evaluated as CloudFormation would; a name from the template is never one
    // the lookup inherits, and a map's own entry is never a pseudo parameter's.
    expect(canonical({ "Fn::Join": [":", ["a", "b"]] }, undefined)).toBe("a:b");
    expect(canonical({ "Fn::Select": ["1", ["a", "b"]] }, undefined)).toBe("b");
    expect(canonical({ "Fn::Sub": "${toString}" }, undefined)).toBeUndefined();
    expect(canonical({ "Fn::Sub": ["${constructor}", {}] }, undefined)).toBeUndefined();
    expect(canonical({ Ref: "toString" }, undefined)).toBe("⟪Ref:toString⟫");
    const region = (value: unknown) =>
      canonical({ "Fn::Sub": ["${AWS::Region}", { "AWS::Region": value }] }, undefined);
    expect(region({ "Fn::If": ["C", "a", "b"] })).toBeUndefined();
    expect(region("x")).toBe("x");
    expect(
      statementWith((s) => {
        s.Resource = { Ref: "toString" };
      }),
    ).toEqual([expect.stringContaining("a reference to what the template doesn't hold: toString")]);
    // A pattern around a reference, which reads as an intrinsic, is read with it taken out.
    expect(
      statementWith((s) => {
        s.Resource = {
          "Fn::Join": ["", ["arn:aws:s3:::${aws:Princip", { Ref: "AWS::Region" }, "alTag/t}"]],
        };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    // Split across an Fn::Join, as the line reads them joined.
    expect(
      statementWith((s) => {
        s.Resource = { "Fn::Join": ["", ["arn:aws:s3:::${aws:Princip", "alTag/team}/*"]] };
      }),
    ).toEqual([expect.stringContaining("on a resource's or principal's tags")]);
    expect(
      statementWith((s) => {
        s.Resource = { "Fn::Join": ["", ["{{", "resolve:ssm:/somewhere}}"]] };
      }),
    ).toEqual([expect.stringContaining("a dynamic reference")]);
    for (const key of ["Resource", "Action"]) {
      expect(
        statementWith((s) => {
          s[key] = "{{resolve:ssm:/somewhere}}";
        }),
        key,
      ).toEqual([expect.stringContaining("a dynamic reference")]);
    }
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
        'Lgtmoose-Workflow/Grant Roles ["⟪Ref:Holder⟫"]',
        `Lgtmoose-Workflow/Holder {"Action":"${get}","Effect":"Allow","Resource":"${secret("lgtmoose/github-app-??????")}"}`,
      ],
    });
    // A function of what it can read reads as its value.
    expect(
      scanned({
        ...statement,
        Resource: { "Fn::Select": [1, [arn("a"), arn("lgtmoose/github-app-??????")]] },
      }).keys,
    ).toEqual(scanned(statement).keys);
    for (const odd of [
      // Intrinsics it doesn't recognise, in Action, Resource or Effect, and parameters.
      { Effect: "Allow", Action: { "Fn::If": ["C", get, "s3:GetObject"] }, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: { "Fn::If": ["C", arn("a"), arn("b")] } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Sub": "arn:aws:secretsmanager:${Name}" } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Select": [0, { "Fn::GetAZs": "" }] } },
      { Effect: "Allow", Action: get, Resource: { "Fn::Select": [2, [arn("a"), arn("b")]] } },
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
    // A variable the map only inherits is no variable.
    expect(flat({ "Fn::Sub": ["${s}", Object.create({ s: "iam" }) as unknown] })).toBe(
      intrinsic("?"),
    );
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
        expect.stringMatching(/a role ARN written out|an import no stack of the app exports/),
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
    // A role or profile, also inside a one-item join.
    for (const value of [
      { "Fn::GetAtt": ["iamRole", "Arn"] },
      { Ref: "profile" },
      { "Fn::Join": ["", [{ "Fn::GetAtt": ["iamRole", "Arn"] }]] },
    ]) {
      expect(scan(exporting(value)).problems, JSON.stringify(value)).toEqual([
        expect.stringContaining('an import of a role or instance profile: "SomeRoleArn"'),
      ]);
    }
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
        s.Condition = { StringEquals: { "aws:SourceAccount": "none" } };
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
    // In another region, against the lean snapshot: only the two grants differ, and the new
    // stack's bootstrap parameter and rule.
    const found = diff(granted, "lean");
    expect(found.removed).toEqual([]);
    const grants = found.added.filter((line) => !/^Extra (Parameters|Rules)\//.test(line));
    expect(grants).toHaveLength(2);
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Extra/Grant"),
        expect.stringContaining(`${secret("lgtmoose/*")}"`),
      ]),
    );
    expect(found.added).toHaveLength(4);
  });

  it("fits the conversation Lambda's 4 KB with the most repositories, hosts and aliases", () => {
    const policy = String(conversationEnv(on)[VERIFY_RUNS_ENV]);
    expect(policy).toBe(verifyRunsEnv({ repos, hosts }));
    expect(policy.length).toBeGreaterThan(VERIFY_RUNS_ENV_MAX_BYTES - 100);
    expect(policy.length).toBeLessThanOrEqual(VERIFY_RUNS_ENV_MAX_BYTES);
    // Synth would have failed past 4 KB (checkEnvironmentSize); this leaves room to spare too.
    expect(environmentBytes(conversationEnv(on))).toBeLessThan(4096 - 512);
  });

  it.each(ALL)(
    "%s: fits the dashboard Lambda's 4 KB with the most repositories and aliases (NIC-1875)",
    (shape) => {
      const env = dashboardEnv(shapes[shape]);
      expect(env[VERIFY_RUNS_ENV]).toBe(verifyRunsEnv({ repos, hosts: [] }));
      // Synth would have failed past 4 KB (checkEnvironmentSize); this leaves room to spare too.
      expect(environmentBytes(env)).toBeLessThan(4096 - 512);
    },
  );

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
    // No dashboard: its runtime settings (`runtimeFileOf`) refuse more than 5 aliases first.
    const config = parseDeployConfig({ ...base, dashboard: false });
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

/** A stack's resources of one type, as [logical ID, resource] pairs. */
const ofType = (templates: Templates, stack: string, type: string) =>
  Object.entries(templates[stack]?.Resources ?? {}).filter(
    ([, resource]) => resource.Type === type,
  );

/** The logical ID a `{ Ref }` or `{ Fn::GetAtt: [id, …] }` names, else undefined. */
function idOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const ref = (value as { Ref?: unknown }).Ref;
  if (typeof ref === "string") return ref;
  const att = (value as { "Fn::GetAtt"?: unknown })["Fn::GetAtt"];
  return Array.isArray(att) && typeof att[0] === "string" ? att[0] : undefined;
}

interface Container {
  Name: string;
  Image?: unknown;
  Environment?: { Name: string; Value: unknown }[];
  Secrets?: unknown[];
  ReadonlyRootFilesystem?: boolean;
  Essential?: boolean;
  User?: string;
  EntryPoint?: string[];
  Command?: string[];
  DependsOn?: { ContainerName: string; Condition: string }[];
  MountPoints?: { SourceVolume: string; ContainerPath: string; ReadOnly: boolean }[];
  LogConfiguration?: unknown;
  LinuxParameters?: { Capabilities?: { Drop?: string[] }; InitProcessEnabled?: boolean };
}
const containerOf = (resource: Resources[string]) =>
  (resource.Properties?.ContainerDefinitions as Container[] | undefined)?.[0];
const envOf = (container: Container | undefined) =>
  Object.fromEntries((container?.Environment ?? []).map(({ Name, Value }) => [Name, Value]));

/** The control task's container environment in the Workflow stack. */
function controlEnv(templates: Templates) {
  const found = ofType(templates, "Lgtmoose-Workflow", "AWS::ECS::TaskDefinition").filter(
    ([, resource]) => containerOf(resource)?.Name === "control",
  );
  if (found.length !== 1) throw new Error(`expected one control task, found ${found.length}`);
  const [[, resource]] = found as [[string, Resources[string]]];
  return envOf(containerOf(resource));
}

/** The run tasks' definitions in the Workflow stack (NIC-1358), one per base image. */
function runTasks(templates: Templates) {
  return ofType(templates, "Lgtmoose-Workflow", "AWS::ECS::TaskDefinition")
    .filter(([, resource]) => containerOf(resource)?.Name === "fetch")
    .map(([id, resource]) => {
      const containers = Object.fromEntries(
        ((resource.Properties?.ContainerDefinitions ?? []) as Container[]).map((container) => [
          container.Name,
          container,
        ]),
      );
      return {
        id,
        resource,
        containers,
        executionRole: idOf(resource.Properties?.ExecutionRoleArn),
      };
    });
}

/** Every statement of the IAM policies, in any stack, attached to a role in `stack`. */
function attachedStatements(templates: Templates, stack: string, role: string): Statement[] {
  return Object.entries(templates).flatMap(([name, template]) =>
    Object.values(template.Resources)
      .filter((r) => r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy")
      .filter((r) =>
        ((r.Properties?.Roles ?? []) as unknown[]).some(
          (ref) =>
            (name === stack && idOf(ref) === role) || JSON.stringify(ref).includes(`GetAtt${role}`),
        ),
      )
      .flatMap(
        (r) =>
          (r.Properties?.PolicyDocument as { Statement: Statement[] } | undefined)?.Statement ?? [],
      ),
  );
}

/**
 * The security group rules of one type in the Network stack whose group is `group`, as
 * `<peer>:<from>-<to>`: the peer group's or prefix list lookup's logical ID without its hash, or
 * the CIDR.
 */
function rulesOf(templates: Templates, type: string, group: string): string[] {
  return ofType(templates, "Lgtmoose-Network", type)
    .filter(([, rule]) => idOf(rule.Properties?.GroupId) === group)
    .map(([, rule]) => {
      const props = rule.Properties ?? {};
      const peer =
        idOf(props.DestinationSecurityGroupId) ??
        idOf(props.DestinationPrefixListId) ??
        idOf(props.SourceSecurityGroupId) ??
        String(props.CidrIp);
      return `${peer.replace(/[0-9A-F]{8}$/, "")}:${String(props.FromPort)}-${String(props.ToPort)}`;
    })
    .sort();
}

const groupId = (templates: Templates, prefix: string) => {
  const found = ofType(templates, "Lgtmoose-Network", "AWS::EC2::SecurityGroup").find(([id]) =>
    new RegExp(`^${prefix}[0-9A-F]{8}$`).test(id),
  );
  if (found === undefined) throw new Error(`no ${prefix}`);
  return found[0];
};

describe("the PATH of the setup and start commands (NIC-2107)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "verify-path-"));
    const programs = { image: ["both"], "work/home/.local/bin": ["both", "installed"] };
    for (const [bin, names] of Object.entries(programs)) {
      mkdirSync(join(dir, bin), { recursive: true });
      for (const name of names) {
        writeFileSync(join(dir, bin, name), `#!/bin/sh\necho ${name} from ${bin}\n`, {
          mode: 0o755,
        });
      }
    }
    mkdirSync(join(dir, "work/run"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** What `script` prints as the container's command runs it, with /work under `dir`. */
  const output = (command: string, file: string, script: string) => {
    writeFileSync(join(dir, "work/run", file), script);
    const ran = spawnSync("/bin/sh", ["-c", command.replaceAll("/work/", `${dir}/work/`)], {
      encoding: "utf8",
      env: { PATH: join(dir, "image") },
    });
    if (command === VERIFY_SETUP_COMMAND) return ran.stdout;
    return readFileSync(join(dir, "work/run/app.log"), "utf8");
  };

  it.each([
    ["setup", VERIFY_SETUP_COMMAND, "setup.sh"],
    ["start", VERIFY_APP_COMMAND, "start.sh"],
  ])("%s finds what setup installed, after the image's own programs", (_, command, file) => {
    expect(output(command, file, "both\ninstalled\n")).toBe(
      "both from image\ninstalled from work/home/.local/bin\n",
    );
  });

  it("a PATH in the run's environment replaces it all for start", () => {
    // As the start script sets the environment (`startScript` in apps/verify-runner).
    expect(output(VERIFY_APP_COMMAND, "start.sh", `export PATH='/only'\necho "$PATH"\n`)).toBe(
      "/only\n",
    );
  });
});

describe("the verify runner (NIC-1321)", () => {
  let noHosts: Templates;
  beforeAll(() => {
    noHosts = synth(parseDeployConfig({ ...base, verify: { ...verify, hosts: [] } }));
  }, 120_000);

  it("off: no runner resources, outputs, proxy or egress rule", () => {
    // enabled: false gives no policy (packages/config), which is all the stacks read.
    expect(runnerParts(off)).toEqual({});
    expect(text(off)).not.toContain(VERIFY_PROXY_SERVICE_NAME);
    expect(text(off)).not.toContain("verify-runner");
    expect(text(off)).not.toContain("PullThroughCacheRule");
  });

  it.each(ALL)(
    "%s: a run task per base image, with no task role and its own execution role, shared with no other task",
    (shape) => {
      const templates = shapes[shape];
      const tasks = runTasks(templates);
      expect(tasks.map(({ id }) => id.replace(/[0-9A-F]{8}$/, ""))).toEqual([
        "VerifyRunTasknode24",
        "VerifyRunTaskpython312",
      ]);
      const [first] = tasks;
      expect(first?.executionRole).toMatch(/^VerifyRunExecutionRole[0-9A-F]{8}$/);
      // No task role (NIC-1398): ECS gives no container in the task AWS credentials.
      for (const task of tasks) {
        expect(task.resource.Properties).not.toHaveProperty("TaskRoleArn");
        expect(task.executionRole).toBe(first?.executionRole);
      }
      expect(
        ofType(templates, "Lgtmoose-Workflow", "AWS::IAM::Role").map(([id]) => id),
      ).not.toContainEqual(expect.stringMatching(/^VerifyRun.*TaskRole/));
      // No other task definition, in any stack, runs as its execution role.
      const ids = new Set(tasks.map(({ id }) => id));
      const others = Object.values(templates).flatMap(({ Resources: resources }) =>
        Object.entries(resources).filter(
          ([id, resource]) => resource.Type === "AWS::ECS::TaskDefinition" && !ids.has(id),
        ),
      );
      expect(others.length).toBeGreaterThan(0);
      for (const [id, other] of others) {
        expect(idOf(other.Properties?.ExecutionRoleArn), id).not.toBe(first?.executionRole);
      }
    },
  );

  it("runs fetch, the app in its base image and the executor, and gives the app no URL, secret or log", () => {
    const [node, python] = runTasks(on);
    const { fetch, app, executor } = node?.containers ?? {};
    expect(Object.keys(node?.containers ?? {})).toEqual(["fetch", "app", "executor"]);
    // The base image through the pull-through cache, by digest; the runner image for the rest.
    expect(JSON.stringify(app?.Image)).toContain(
      `lgtmoose-verify/docker/library/node@sha256:${"a".repeat(64)}`,
    );
    expect(JSON.stringify(python?.containers.app?.Image)).toContain(
      `lgtmoose-verify/docker/library/python@sha256:${"b".repeat(64)}`,
    );
    expect(fetch?.Image).toEqual(executor?.Image);
    expect(JSON.stringify(fetch?.Image)).toContain("cdk-hnb659fds-container-assets");
    // Who's essential, and in what order they start.
    expect([fetch?.Essential, app?.Essential, executor?.Essential]).toEqual([false, false, true]);
    expect(app?.DependsOn).toEqual([{ ContainerName: "fetch", Condition: "SUCCESS" }]);
    expect(executor?.DependsOn).toEqual([
      { ContainerName: "fetch", Condition: "SUCCESS" },
      { ContainerName: "app", Condition: "START" },
    ]);
    // The app: uid 10001, no capabilities, read-only, its start script under /bin/sh.
    expect(app?.User).toBe("10001:10001");
    expect(app?.LinuxParameters?.Capabilities?.Drop).toEqual(["ALL"]);
    expect(app?.EntryPoint).toEqual(["/bin/sh", "-c"]);
    expect(app?.Command).toEqual([
      'PATH="$PATH:/work/home/.local/bin" /bin/sh /work/run/start.sh > /work/run/app.log 2>&1; echo $? > /work/run/app.exit',
    ]);
    // No URL, secret, proxy setting or log driver: its output goes through the executor. Its home
    // and caches are where the setup task left them (NIC-1382).
    expect(envOf(app)).toEqual({
      HOME: "/work/home",
      XDG_CACHE_HOME: "/work/home/.cache",
      GOPATH: "/work/home/go",
      GOMODCACHE: "/work/home/go/pkg/mod",
      CARGO_HOME: "/work/home/.cargo",
      GRADLE_USER_HOME: "/work/home/.gradle",
    });
    expect(app?.Secrets).toBeUndefined();
    expect(app?.LogConfiguration).toBeUndefined();
    // The runner's own containers never look for programs where the app can write (NIC-2107).
    expect(JSON.stringify([fetch, executor])).not.toContain(".local/bin");
    // Only fetch and the executor get the proxy settings, and which part each is.
    expect(envOf(fetch)).toEqual({
      HTTPS_PROXY: VERIFY_PROXY_URL,
      NO_PROXY: expect.any(String),
      LGTMOOSE_VERIFY_PART: "fetch",
    });
    expect(envOf(executor)).toMatchObject({ LGTMOOSE_VERIFY_PART: "executor" });
    expect(VERIFY_PROXY_URL).not.toBe(PROXY_URL);
    for (const container of [fetch, app, executor]) {
      expect(container?.ReadonlyRootFilesystem).toBe(true);
      expect(container?.Secrets).toBeUndefined();
    }
    // The app never mounts the input's volume; the executor reads /work and the input only.
    const mounts = (container: Container | undefined) =>
      (container?.MountPoints ?? []).map(
        (m) => `${m.SourceVolume}:${m.ContainerPath}${m.ReadOnly ? ":ro" : ""}`,
      );
    expect(mounts(fetch)).toEqual([
      "work:/work",
      "input:/verify-input",
      "fetch-tmp:/tmp",
      "app-tmp:/app-tmp",
    ]);
    expect(mounts(app)).toEqual(["work:/work", "app-tmp:/tmp"]);
    expect(mounts(executor)).toEqual([
      "work:/work:ro",
      "input:/verify-input:ro",
      "executor-tmp:/tmp",
    ]);
  });

  it("pulls base images through an ECR Public pull-through cache, and nothing from Docker Hub", () => {
    const rules = ofType(on, "Lgtmoose-Workflow", "AWS::ECR::PullThroughCacheRule");
    expect(rules.map(([, rule]) => rule.Properties)).toEqual([
      { EcrRepositoryPrefix: "lgtmoose-verify", UpstreamRegistryUrl: "public.ecr.aws" },
    ]);
  });

  it.each(ALL)(
    "%s: its execution role only pulls the images and writes the logs, and reads no secret",
    (shape) => {
      const templates = shapes[shape];
      const [{ executionRole } = { executionRole: undefined }] = runTasks(templates);
      if (executionRole === undefined) throw new Error("no execution role");
      // The execution role pulls the images and writes the logs: nothing else, and no secret.
      const execution = attachedStatements(templates, "Lgtmoose-Workflow", executionRole);
      const actions = execution.flatMap((statement) => listed(statement.Action));
      expect(actions.length).toBeGreaterThan(0);
      for (const action of actions) expect(action).toMatch(/^(ecr|logs):/);
      // A base image's first pull may make and fill its repository, under the prefix only.
      const cache = execution.find((statement) =>
        listed(statement.Action).includes("ecr:BatchImportUpstreamImage"),
      );
      expect(
        listed(cache?.Action)
          .map(String)
          .toSorted((a, b) => a.localeCompare(b)),
      ).toEqual([
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:BatchImportUpstreamImage",
        "ecr:CreateRepository",
        "ecr:GetDownloadUrlForLayer",
      ]);
      expect(JSON.stringify(cache?.Resource)).toContain(":repository/lgtmoose-verify/*");
      expect(
        Object.keys(
          templates["Lgtmoose-Workflow"]?.Resources[executionRole]?.Properties ?? {},
        ).sort(),
      ).toEqual(["AssumeRolePolicyDocument", "Tags"]);
    },
  );

  it("its network reaches only the verify proxy, the VPC endpoints and S3, and nothing reaches it", () => {
    const runner = groupId(on, "VerifyRunnerSg");
    const proxy = groupId(on, "VerifyProxySg");
    const group = on["Lgtmoose-Network"]?.Resources[runner];
    // No inline rule: nothing to the internet, the database or the review proxy.
    expect(group?.Properties?.SecurityGroupEgress).toBeUndefined();
    expect(group?.Properties?.SecurityGroupIngress).toBeUndefined();
    expect(rulesOf(on, "AWS::EC2::SecurityGroupEgress", runner)).toEqual([
      "EndpointSg:443-443",
      "S3PrefixListLookup:443-443",
      `VerifyProxySg:${PROXY_PORT}-${PROXY_PORT}`,
    ]);
    expect(rulesOf(on, "AWS::EC2::SecurityGroupIngress", runner)).toEqual([]);
    // Only the runner may use the verify proxy, and the runner no other group.
    expect(rulesOf(on, "AWS::EC2::SecurityGroupIngress", proxy)).toEqual([
      `VerifyRunnerSg:${PROXY_PORT}-${PROXY_PORT}`,
    ]);
    const fromRunner = ofType(on, "Lgtmoose-Network", "AWS::EC2::SecurityGroupIngress").filter(
      ([, rule]) => idOf(rule.Properties?.SourceSecurityGroupId) === runner,
    );
    expect(fromRunner.map(([, rule]) => idOf(rule.Properties?.GroupId))).toEqual([proxy]);
  });

  it("the verify proxy allows verify.hosts only, and the review proxy none of them", () => {
    const tasks = ofType(on, "Lgtmoose-Proxy", "AWS::ECS::TaskDefinition");
    const allowed = Object.fromEntries(
      tasks.map(([id, task]) => [
        id.replace(/[0-9A-F]{8}$/, ""),
        String(envOf(containerOf(task)).ALLOWED_HOSTS),
      ]),
    );
    expect(allowed).toEqual({
      Task: egressAllowlist(CONFIGS.lean).join(","),
      VerifyTask: [...hosts].sort().join(","),
      VerifySetupTask: expect.any(String),
    });
    for (const host of hosts) {
      expect(allowed.Task?.split(",")).not.toContain(host);
      expect(allowed.VerifySetupTask?.split(",")).not.toContain(host);
    }
    // Its own name and its own group.
    const names = ofType(on, "Lgtmoose-Proxy", "AWS::ServiceDiscovery::Service").map(
      ([, service]) => service.Properties?.Name,
    );
    expect(names).toHaveLength(3);
    expect(names).toEqual(
      expect.arrayContaining([
        PROXY_SERVICE_NAME,
        VERIFY_PROXY_SERVICE_NAME,
        VERIFY_SETUP_PROXY_SERVICE_NAME,
      ]),
    );
    const [verifyService] = ofType(on, "Lgtmoose-Proxy", "AWS::ECS::Service").filter(
      ([id]) => id.startsWith("Verify") && !id.startsWith("VerifySetup"),
    );
    expect(JSON.stringify(verifyService?.[1].Properties?.NetworkConfiguration)).toMatch(
      /ExportsOutputFnGetAttVerifyProxySg[0-9A-F]{8}GroupId/,
    );
  });

  it("with no verify.hosts: no verify proxy, and no way out but the endpoints and S3", () => {
    // Only the setup proxy (NIC-1382), which doesn't depend on verify.hosts.
    for (const part of runnerParts(noHosts)["Lgtmoose-Proxy"] ?? []) {
      expect(part).toMatch(/^VerifySetup/);
    }
    expect(text(noHosts)).not.toContain(VERIFY_PROXY_SERVICE_NAME);
    for (const task of runTasks(noHosts)) {
      expect(Object.keys(envOf(task.containers.fetch))).toEqual([
        "NO_PROXY",
        "LGTMOOSE_VERIFY_PART",
      ]);
      expect(Object.keys(envOf(task.containers.executor))).toEqual([
        "NO_PROXY",
        "LGTMOOSE_VERIFY_PART",
      ]);
    }
    const runner = groupId(noHosts, "VerifyRunnerSg");
    expect(rulesOf(noHosts, "AWS::EC2::SecurityGroupEgress", runner)).toEqual([
      "EndpointSg:443-443",
      "S3PrefixListLookup:443-443",
    ]);
    expect(() => groupId(noHosts, "VerifyProxySg")).toThrow("no VerifyProxySg");
  });
});

/** The setup tasks' definitions in the Workflow stack (NIC-1382), one per base image. */
function setupTasks(templates: Templates) {
  return ofType(templates, "Lgtmoose-Workflow", "AWS::ECS::TaskDefinition")
    .filter(([, resource]) => containerOf(resource)?.Name === "setup-fetch")
    .map(([id, resource]) => ({
      id,
      resource,
      containers: Object.fromEntries(
        ((resource.Properties?.ContainerDefinitions ?? []) as Container[]).map((container) => [
          container.Name,
          container,
        ]),
      ),
      executionRole: idOf(resource.Properties?.ExecutionRoleArn),
    }));
}

describe("the verify setup tasks (NIC-1382)", () => {
  it("off: no setup task, setup proxy or setup group", () => {
    expect(text(off)).not.toContain(VERIFY_SETUP_PROXY_SERVICE_NAME);
    expect(text(off)).not.toContain("VerifySetup");
    expect(setupTasks(off)).toEqual([]);
  });

  it.each(ALL)(
    "%s: a setup task per base image, with no task role and an execution role of its own that only pulls and logs",
    (shape) => {
      const templates = shapes[shape];
      const tasks = setupTasks(templates);
      expect(tasks.map(({ id }) => id.replace(/[0-9A-F]{8}$/, ""))).toEqual([
        "VerifySetupTasknode24",
        "VerifySetupTaskpython312",
      ]);
      const [first] = tasks;
      expect(first?.executionRole).toMatch(/^VerifySetupExecutionRole[0-9A-F]{8}$/);
      for (const task of tasks) {
        expect(task.resource.Properties).not.toHaveProperty("TaskRoleArn");
        expect(task.executionRole).toBe(first?.executionRole);
      }
      // No other task definition runs as it, the run tasks included.
      const ids = new Set(tasks.map(({ id }) => id));
      for (const { Resources: resources } of Object.values(templates)) {
        for (const [id, other] of Object.entries(resources)) {
          if (other.Type !== "AWS::ECS::TaskDefinition" || ids.has(id)) continue;
          expect(idOf(other.Properties?.ExecutionRoleArn), id).not.toBe(first?.executionRole);
        }
      }
      const role = first?.executionRole ?? "";
      const actions = attachedStatements(templates, "Lgtmoose-Workflow", role).flatMap(
        (statement) => listed(statement.Action),
      );
      expect(actions.length).toBeGreaterThan(0);
      for (const action of actions) expect(action).toMatch(/^(ecr|logs):/);
      expect(
        Object.keys(templates["Lgtmoose-Workflow"]?.Resources[role]?.Properties ?? {}).sort(),
      ).toEqual(["AssumeRolePolicyDocument", "Tags"]);
    },
  );

  it("runs setup-fetch, setup in its base image and the carrier, with no URL or environment value in setup", () => {
    const [node, python] = setupTasks(on);
    const { "setup-fetch": fetch, setup, carrier } = node?.containers ?? {};
    expect(Object.keys(node?.containers ?? {})).toEqual(["setup-fetch", "setup", "carrier"]);
    expect(JSON.stringify(setup?.Image)).toContain(
      `lgtmoose-verify/docker/library/node@sha256:${"a".repeat(64)}`,
    );
    expect(JSON.stringify(python?.containers.setup?.Image)).toContain(
      `lgtmoose-verify/docker/library/python@sha256:${"b".repeat(64)}`,
    );
    // The runner's image, as the run task's fetch has it.
    expect(fetch?.Image).toEqual(carrier?.Image);
    expect(fetch?.Image).toEqual(runTasks(on)[0]?.containers.fetch?.Image);
    // The carrier starts only once setup has stopped, and its end ends the task.
    expect([fetch?.Essential, setup?.Essential, carrier?.Essential]).toEqual([false, false, true]);
    expect(setup?.DependsOn).toEqual([{ ContainerName: "setup-fetch", Condition: "SUCCESS" }]);
    expect(carrier?.DependsOn).toEqual([
      { ContainerName: "setup-fetch", Condition: "SUCCESS" },
      { ContainerName: "setup", Condition: "COMPLETE" },
    ]);
    // Setup: uid 10001, no capabilities, read-only, its script under /bin/sh, its log kept.
    expect(setup?.User).toBe("10001:10001");
    expect(setup?.LinuxParameters?.Capabilities?.Drop).toEqual(["ALL"]);
    expect(setup?.LinuxParameters?.InitProcessEnabled).toBe(true);
    expect(setup?.EntryPoint).toEqual(["/bin/sh", "-c"]);
    expect(setup?.Command).toEqual([
      'PATH="$PATH:/work/home/.local/bin" /bin/sh /work/run/setup.sh 2>&1; echo $? > /work/run/setup.exit',
    ]);
    expect(setup?.LogConfiguration).toBeDefined();
    // Its home and caches under /work, and the setup proxy: nothing else.
    expect(envOf(setup)).toEqual({
      HOME: "/work/home",
      XDG_CACHE_HOME: "/work/home/.cache",
      GOPATH: "/work/home/go",
      GOMODCACHE: "/work/home/go/pkg/mod",
      CARGO_HOME: "/work/home/.cargo",
      GRADLE_USER_HOME: "/work/home/.gradle",
      HTTPS_PROXY: VERIFY_SETUP_PROXY_URL,
      https_proxy: VERIFY_SETUP_PROXY_URL,
      // Yarn Berry reads no other (NIC-1870).
      YARN_HTTPS_PROXY: VERIFY_SETUP_PROXY_URL,
      // Node's own fetch, and so corepack, reads HTTPS_PROXY only with it (NIC-2107).
      NODE_USE_ENV_PROXY: "1",
      JAVA_TOOL_OPTIONS: `-Dhttps.proxyHost=${VERIFY_SETUP_PROXY_SERVICE_NAME}.lgtmoose.internal -Dhttps.proxyPort=${PROXY_PORT}`,
    });
    expect(VERIFY_SETUP_PROXY_URL).not.toBe(VERIFY_PROXY_URL);
    // setup-fetch and the carrier: which part each is, and no proxy.
    expect(envOf(fetch)).toEqual({ LGTMOOSE_VERIFY_PART: "setup-fetch" });
    expect(envOf(carrier)).toEqual({ LGTMOOSE_VERIFY_PART: "carrier" });
    expect(JSON.stringify([fetch, carrier])).not.toContain(".local/bin");
    for (const container of [fetch, setup, carrier]) {
      expect(container?.ReadonlyRootFilesystem).toBe(true);
      expect(container?.Secrets).toBeUndefined();
    }
    const mounts = (container: Container | undefined) =>
      (container?.MountPoints ?? []).map(
        (m) => `${m.SourceVolume}:${m.ContainerPath}${m.ReadOnly ? ":ro" : ""}`,
      );
    expect(mounts(fetch)).toEqual(["work:/work", "fetch-tmp:/tmp", "setup-tmp:/app-tmp"]);
    expect(mounts(setup)).toEqual(["work:/work", "setup-tmp:/tmp"]);
    expect(mounts(carrier)).toEqual(["work:/work:ro", "carrier-tmp:/tmp"]);
  });

  it("its network reaches only the setup proxy, the VPC endpoints and S3, and the runner's doesn't reach the setup proxy", () => {
    const setup = groupId(on, "VerifySetupSg");
    const proxy = groupId(on, "VerifySetupProxySg");
    const group = on["Lgtmoose-Network"]?.Resources[setup];
    expect(group?.Properties?.SecurityGroupEgress).toBeUndefined();
    expect(group?.Properties?.SecurityGroupIngress).toBeUndefined();
    expect(rulesOf(on, "AWS::EC2::SecurityGroupEgress", setup)).toEqual([
      "EndpointSg:443-443",
      "S3PrefixListLookup:443-443",
      `VerifySetupProxySg:${PROXY_PORT}-${PROXY_PORT}`,
    ]);
    expect(rulesOf(on, "AWS::EC2::SecurityGroupIngress", setup)).toEqual([]);
    expect(rulesOf(on, "AWS::EC2::SecurityGroupIngress", proxy)).toEqual([
      `VerifySetupSg:${PROXY_PORT}-${PROXY_PORT}`,
    ]);
    expect(on["Lgtmoose-Network"]?.Resources[proxy]?.Properties?.SecurityGroupEgress).toEqual([
      expect.objectContaining({ CidrIp: "0.0.0.0/0", FromPort: 443, ToPort: 443 }),
    ]);
    // The runner's group reaches neither the setup proxy nor the setup tasks.
    const runner = groupId(on, "VerifyRunnerSg");
    for (const rule of rulesOf(on, "AWS::EC2::SecurityGroupEgress", runner)) {
      expect(rule).not.toMatch(/^VerifySetup/);
    }
    // In the outputs, for starting a setup task.
    const outputs = on["Lgtmoose-Workflow"]?.Outputs ?? {};
    expect(Object.keys(outputs)).toEqual(
      expect.arrayContaining([
        STACK_OUTPUTS.workflow.verifySetupTaskDefinitionArns,
        STACK_OUTPUTS.workflow.verifySetupSecurityGroupId,
      ]),
    );
  });

  it("the setup proxy allows the package registries and verify.setupHosts, and no other proxy allows them", () => {
    const allowed = Object.fromEntries(
      ofType(on, "Lgtmoose-Proxy", "AWS::ECS::TaskDefinition").map(([id, task]) => [
        id.replace(/[0-9A-F]{8}$/, ""),
        String(envOf(containerOf(task)).ALLOWED_HOSTS).split(","),
      ]),
    );
    expect(allowed.VerifySetupTask).toEqual([...VERIFY_SETUP_REGISTRY_HOSTS, SETUP_HOST].sort());
    for (const host of [...VERIFY_SETUP_REGISTRY_HOSTS, SETUP_HOST]) {
      expect(allowed.Task).not.toContain(host);
      expect(allowed.VerifyTask).not.toContain(host);
    }
    const [service] = ofType(on, "Lgtmoose-Proxy", "AWS::ECS::Service").filter(([id]) =>
      id.startsWith("VerifySetup"),
    );
    expect(service?.[1].Properties?.DesiredCount).toBe(1);
    expect(JSON.stringify(service?.[1].Properties?.NetworkConfiguration)).toMatch(
      /ExportsOutputFnGetAttVerifySetupProxySg[0-9A-F]{8}GroupId/,
    );
    expect(Object.keys(on["Lgtmoose-Proxy"]?.Outputs ?? {})).toContain(
      STACK_OUTPUTS.proxy.verifySetupProxyUrl,
    );
  });
});

/** A state machine's definition, with each reference in it written as `⟪its logical ID⟫`. */
function definitionOf(resource: Resources[string] | undefined): {
  States: Record<string, Record<string, unknown>>;
} {
  const body = resource?.Properties?.DefinitionString as { "Fn::Join": [string, unknown[]] };
  const text = body["Fn::Join"][1]
    .map((part) => (typeof part === "string" ? part : `⟪${idOf(part) ?? "?"}⟫`))
    .join("");
  return JSON.parse(text) as { States: Record<string, Record<string, unknown>> };
}

describe("the verify workflow (NIC-1357)", () => {
  const workflow = () => {
    const [found, ...more] = ofType(
      on,
      "Lgtmoose-Workflow",
      "AWS::StepFunctions::StateMachine",
    ).filter(([id]) => id.startsWith("VerifyWorkflowStateMachine"));
    if (found === undefined || more.length > 0) throw new Error("expected one verify workflow");
    return { id: found[0], states: definitionOf(found[1]).States };
  };

  it("off: no verify workflow, and the conversation Lambda can't start one", () => {
    expect(
      ofType(off, "Lgtmoose-Workflow", "AWS::StepFunctions::StateMachine").map(([id]) => id),
    ).not.toContainEqual(expect.stringContaining("Verify"));
    expect(conversationEnv(off)).not.toHaveProperty("VERIFY_STATE_MACHINE_ARN");
  });

  it("starts the base image's run task with its presigned URLs, none to the app, with no task role, and stops it after every run", () => {
    const { states } = workflow();
    const start = states.StartRunner ?? {};
    // Request-response: the workflow keeps the task's ARN, to stop it by.
    expect(start.Resource).toMatch(/:states:::ecs:runTask$/);
    expect(start.Parameters).toMatchObject({
      "TaskDefinition.$": "$.runTask.family",
      LaunchType: "FARGATE",
      NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: "DISABLED" } },
    });
    // Fetch gets the GETs and only the executor the result's PUT; the app nothing, and no
    // container a task role. These names must stay: an execution started before a deploy passes
    // them to the task definition's latest revision, so renaming one (here, in the task
    // definition or in the runner) fails the runs in flight (docs/verify.md, NIC-1615).
    expect((start.Parameters as Record<string, unknown>).Overrides).toEqual({
      ContainerOverrides: [
        {
          Name: "fetch",
          Environment: [{ Name: "LGTMOOSE_VERIFY_URLS", "Value.$": "$.presigned.fetch" }],
        },
        {
          Name: "executor",
          Environment: [{ Name: "LGTMOOSE_VERIFY_URLS", "Value.$": "$.presigned.executor" }],
        },
      ],
    });
    // The fixed map: the image prepare names picks its task definition's family, with no
    // revision, so a deploy during a run doesn't take away the revision it named (NIC-1400); any
    // other image is recorded as blocked.
    const tasks = runTasks(on);
    const families = tasks.map(({ resource }) => resource.Properties?.Family);
    expect(families).toEqual([expect.any(String), expect.any(String)]);
    expect(states["RunTask?"]).toEqual({
      Type: "Choice",
      Choices: [
        { Variable: "$.prepared.image", StringEquals: "node24", Next: "RunTask1" },
        { Variable: "$.prepared.image", StringEquals: "python312", Next: "RunTask2" },
      ],
      Default: "NoRunTask",
    });
    expect(states.RunTask1).toEqual({
      Type: "Pass",
      Comment: "node24",
      ResultPath: "$.runTask",
      Parameters: { family: families[0] },
      Next: "StartRunner",
    });
    expect(states.RunTask2).toMatchObject({ Parameters: { family: families[1] } });
    expect(states.NoRunTask).toEqual({
      Type: "Pass",
      Parameters: { Error: "no run task for this base image" },
      ResultPath: "$.error",
      Next: "FinishFailed",
    });
    // After a setup task, the run's fetch gets the packed /work in place of the checkout.
    expect(states.Presign?.Parameters).toEqual({
      action: "verify-run",
      "verifyRunId.$": "$.verifyRunId",
      "setup.$": "$.prepared.setup",
    });
    // Whether ECS no longer describes the task, it stopped on its own or it ran out its looks,
    // the next state is the stop.
    const done = states["RunnerDone?"] as { Choices: { Next: string }[]; Default: string };
    expect(done.Choices.map((choice) => choice.Next)).toEqual([
      "StopRunner",
      "StopRunner",
      "StopRunner",
    ]);
    expect(done.Choices[0]).toEqual({
      Variable: "$.task.Tasks[0]",
      IsPresent: false,
      Next: "StopRunner",
    });
    expect(JSON.stringify(done.Choices[1])).toContain("$.task.Tasks[0].LastStatus");
    expect(JSON.stringify(done.Choices[2])).toContain("$.prepared.polls");
    expect(done.Default).toBe("WaitForRunner");
    expect(states.WaitForRunner?.Seconds).toBe(RUNNER_POLL.toSeconds());
    expect(states.LookAtRunner?.Catch).toEqual([
      { ErrorEquals: ["States.ALL"], Next: "StopRunner", ResultPath: null },
    ]);
    expect(states.StopRunner).toMatchObject({
      Resource: expect.stringMatching(/:states:::aws-sdk:ecs:stopTask$/),
      Next: "Finish",
    });
  });

  it("picks the run task right after presigning, and may pass only the run and setup tasks' execution roles", () => {
    const { states } = workflow();
    expect(states.Presign?.Next).toBe("RunTask?");
    expect(Object.keys(states)).not.toContain("RunnerRole?");
    const [{ executionRole } = { executionRole: undefined }] = runTasks(on);
    if (executionRole === undefined) throw new Error("no execution role");
    const passing = statementsIn(on)
      .filter(({ statement }) => listed(statement.Action).includes("iam:PassRole"))
      .filter(({ statement }) =>
        listed(statement.Resource).some((resource) => idOf(resource) === executionRole),
      );
    expect(passing.map(({ id }) => id.replace(/[0-9A-F]{8}$/, ""))).toEqual([
      "VerifyWorkflowStartRunnerPolicy",
    ]);
    const [setup] = setupTasks(on);
    expect(listed(passing[0]?.statement.Resource).map((resource) => idOf(resource))).toEqual([
      executionRole,
      setup?.executionRole,
    ]);
    // It runs any revision of the run and setup tasks' families, and nothing else (NIC-1400).
    const running = statementsIn(on)
      .filter(({ id }) => id.startsWith("VerifyWorkflowStartRunnerPolicy"))
      .filter(({ statement }) => listed(statement.Action).includes("ecs:RunTask"));
    expect(running).toHaveLength(1);
    expect(
      listed(running[0]?.statement.Resource).map((resource) => canonical(resource, undefined)),
    ).toEqual(
      [...runTasks(on), ...setupTasks(on)].map(({ resource }) =>
        expect.stringMatching(
          new RegExp(
            `^arn:⟪Partition⟫:ecs:[a-z0-9-]+:\\d{12}:task-definition/${String(resource.Properties?.Family)}:\\*$`,
          ),
        ),
      ),
    );
  });

  it("records a start that gave no task as blocked, through FinishFailed", () => {
    const { states } = workflow();
    // No selector on the start or the look: one naming a task that isn't there would fail the
    // execution where no catch reaches it, and leave the run running.
    expect(states.StartRunner).not.toHaveProperty("ResultSelector");
    expect(states.StartRunner?.Next).toBe("RunnerStarted?");
    expect(states.LookAtRunner).not.toHaveProperty("ResultSelector");
    expect(states["RunnerStarted?"]).toEqual({
      Type: "Choice",
      Choices: [{ Variable: "$.runner.Tasks[0].TaskArn", IsPresent: true, Next: "PollStart" }],
      Default: "RunnerNotStarted",
    });
    expect(states.RunnerNotStarted).toEqual({
      Type: "Pass",
      Parameters: { Error: "the runner task didn't start" },
      ResultPath: "$.error",
      Next: "FinishFailed",
    });
    // FinishFailed hands that reason to the control task, which records the run as blocked.
    expect(JSON.stringify(states.FinishFailed?.Parameters)).toContain(
      '{"Name":"LGTMOOSE_ERROR","Value.$":"$.error.Error"}',
    );
    expect(states.FinishFailed?.Next).toBe("VerifyRunFailed");
    for (const name of ["LookAtRunner", "StopRunner"]) {
      expect(JSON.stringify(states[name]?.Parameters)).toContain("$.runner.Tasks[0].TaskArn");
    }
  });

  it("names the started task to Finish, never to FinishFailed, and lets the control task read prices", () => {
    const { states } = workflow();
    // Finish settles the run's compute at the task's time as ECS reports it (NIC-1381).
    expect(JSON.stringify(states.Finish?.Parameters)).toContain(
      '{"Name":"LGTMOOSE_VERIFY_TASK_ARN","Value.$":"$.runner.Tasks[0].TaskArn"}',
    );
    expect(JSON.stringify(states.FinishFailed?.Parameters)).not.toContain(
      "LGTMOOSE_VERIFY_TASK_ARN",
    );
    const pricing = statementsIn(on).filter(({ statement }) =>
      listed(statement.Action).includes("pricing:GetProducts"),
    );
    expect(pricing.map(({ id }) => id.replace(/[0-9A-F]{8}$/, ""))).toEqual([
      "VerifyWorkflowControlPolicy",
    ]);
    expect(pricing[0]?.statement).toEqual({
      Action: "pricing:GetProducts",
      Effect: "Allow",
      Resource: "*",
    });
    expect(
      statementsIn(off).some(({ statement }) =>
        listed(statement.Action).includes("pricing:GetProducts"),
      ),
    ).toBe(false);
  });

  it("signs URLs that outlive the longest run, and only the conversation Lambda may start it", () => {
    const presign = ofType(on, "Lgtmoose-Workflow", "AWS::Lambda::Function").find(([id]) =>
      id.startsWith("ReviewPresignFunction"),
    );
    const variables = (
      presign?.[1].Properties?.Environment as { Variables?: Record<string, unknown> } | undefined
    )?.Variables;
    const ttl = Number(variables?.LGTMOOSE_URL_TTL_SECONDS);
    expect(ttl).toBeGreaterThanOrEqual(VERIFY_RUNNER_DEADLINE.toSeconds());
    // The setup task's URLs are signed before it starts, and its carrier's PUT is used last
    // (NIC-1382): its 20 minutes and the start-up allowance (`SETUP_DEADLINE_MS` in
    // @lgtmoose/control).
    expect(VERIFY_SETUP_DEADLINE.toMinutes()).toBe(20 + 10);
    expect(ttl).toBeGreaterThanOrEqual(VERIFY_SETUP_DEADLINE.toSeconds());
    const { id } = workflow();
    const starts = Object.entries(on).flatMap(([stack, template]) =>
      Object.entries(template.Resources)
        .filter(([, resource]) => resource.Type === "AWS::IAM::Policy")
        .flatMap(([policy, resource]) =>
          listed(
            (resource.Properties?.PolicyDocument as { Statement?: unknown } | undefined)?.Statement,
          )
            .filter((statement) => JSON.stringify(statement).includes("states:StartExecution"))
            .filter((statement) => JSON.stringify(statement).includes(id))
            .map(() => `${stack}/${policy.replace(/[0-9A-F]{8}$/, "")}`),
        ),
    );
    expect(starts).toEqual(["Lgtmoose-Workflow/VerifyStartPolicy"]);
  });

  it("runs the setup task first for a run with verify.setup, stops it on every path, and starts the run only on the carrier's 0 (NIC-1382)", () => {
    const { states } = workflow();
    // The setup task's ARN is "" until one started, so both finishes can always name it.
    expect(states.Begin).toEqual({
      Type: "Pass",
      Result: { Arn: "" },
      ResultPath: "$.setupTask",
      Next: "Prepare",
    });
    for (const step of ["Finish", "FinishFailed"]) {
      expect(JSON.stringify(states[step]?.Parameters)).toContain(
        '{"Name":"LGTMOOSE_VERIFY_SETUP_TASK_ARN","Value.$":"$.setupTask.Arn"}',
      );
    }
    expect(states["Setup?"]).toEqual({
      Type: "Choice",
      Choices: [{ Variable: "$.prepared.setup", BooleanEquals: true, Next: "PresignSetup" }],
      Default: "Presign",
    });
    expect(states.PresignSetup?.Parameters).toMatchObject({
      action: "verify-setup",
      "verifyRunId.$": "$.verifyRunId",
    });
    expect(states.PresignSetup?.Next).toBe("SetupTask?");
    // The fixed map, as for the run tasks.
    const families = setupTasks(on).map(({ resource }) => resource.Properties?.Family);
    expect(states["SetupTask?"]).toEqual({
      Type: "Choice",
      Choices: [
        { Variable: "$.prepared.image", StringEquals: "node24", Next: "SetupTask1" },
        { Variable: "$.prepared.image", StringEquals: "python312", Next: "SetupTask2" },
      ],
      Default: "NoSetupTask",
    });
    expect(states.SetupTask1).toMatchObject({
      Parameters: { family: families[0] },
      ResultPath: "$.setupRunTask",
      Next: "StartSetup",
    });
    // setup-fetch gets the GETs, the carrier the PUT, setup nothing; no public address (security
    // test: the runner's subnets and the setup group). These names must stay too (NIC-1615).
    const start = states.StartSetup ?? {};
    expect(start.Resource).toMatch(/:states:::ecs:runTask$/);
    expect(start.Parameters).toMatchObject({
      "TaskDefinition.$": "$.setupRunTask.family",
      NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: "DISABLED" } },
    });
    expect((start.Parameters as Record<string, unknown>).Overrides).toEqual({
      ContainerOverrides: [
        {
          Name: "setup-fetch",
          Environment: [{ Name: "LGTMOOSE_VERIFY_URLS", "Value.$": "$.presignedSetup.fetch" }],
        },
        {
          Name: "carrier",
          Environment: [{ Name: "LGTMOOSE_VERIFY_URLS", "Value.$": "$.presignedSetup.carrier" }],
        },
      ],
    });
    expect(states["SetupStarted?"]).toEqual({
      Type: "Choice",
      Choices: [
        { Variable: "$.setupRunner.Tasks[0].TaskArn", IsPresent: true, Next: "SetupRecorded" },
      ],
      Default: "SetupNotStarted",
    });
    expect(states.SetupRecorded).toMatchObject({
      Parameters: { "Arn.$": "$.setupRunner.Tasks[0].TaskArn" },
      ResultPath: "$.setupTask",
    });
    // Every way out of the looks goes through the stop.
    const done = states["SetupDone?"] as { Choices: { Next: string }[]; Default: string };
    expect(done.Choices.map((choice) => choice.Next)).toEqual([
      "StopSetup",
      "StopSetup",
      "StopSetup",
    ]);
    expect(JSON.stringify(done.Choices[2])).toContain("$.prepared.setupPolls");
    expect(states.LookAtSetup?.Catch).toEqual([
      { ErrorEquals: ["States.ALL"], Next: "StopSetup", ResultPath: "$.setupLook" },
    ]);
    for (const name of ["LookAtSetup", "StopSetup"]) {
      expect(JSON.stringify(states[name]?.Parameters)).toContain("$.setupTask.Arn");
    }
    expect(states.StopSetup).toMatchObject({
      Resource: expect.stringMatching(/:states:::aws-sdk:ecs:stopTask$/),
      Next: "SetupLooked?",
      Catch: [{ ErrorEquals: ["States.ALL"], Next: "SetupLooked?", ResultPath: null }],
    });
    // A task the last look didn't see is gone; one that hadn't stopped ran out of polls. Only a
    // stopped one has a carrier exit code to read (NIC-1872).
    expect(states["SetupLooked?"]).toEqual({
      Type: "Choice",
      Choices: [
        { Variable: "$.setupLook.Tasks[0]", IsPresent: false, Next: "SetupGone" },
        {
          Not: { Variable: "$.setupLook.Tasks[0].LastStatus", StringEquals: "STOPPED" },
          Next: "SetupTimedOut",
        },
      ],
      Default: "ReadCarrier",
    });
    // Only a stopped task's carrier exit code 0 goes on to the run; each other end has a reason.
    expect(states.ReadCarrier?.Parameters).toEqual({
      "containers.$": "$.setupLook.Tasks[0].Containers[?(@.Name == 'carrier')]",
    });
    expect(states["SetupResult?"]).toEqual({
      Type: "Choice",
      Choices: [
        { Variable: "$.carrier.containers[0].ExitCode", IsPresent: false, Next: "SetupNoCarrier" },
        { Variable: "$.carrier.containers[0].ExitCode", NumericEquals: 0, Next: "Presign" },
        {
          Variable: "$.carrier.containers[0].ExitCode",
          NumericEquals: 10,
          Next: "SetupCommandFailed",
        },
        { Variable: "$.carrier.containers[0].ExitCode", NumericEquals: 11, Next: "SetupTooLarge" },
      ],
      Default: "SetupCarrierFailed",
    });
    const reasons = {
      NoSetupTask: SETUP_FAILURES.noTask,
      SetupNotStarted: SETUP_FAILURES.notStarted,
      SetupGone: SETUP_FAILURES.other,
      SetupTimedOut: SETUP_FAILURES.timedOut,
      SetupNoCarrier: SETUP_FAILURES.other,
      SetupCommandFailed: SETUP_FAILURES.failed,
      SetupTooLarge: SETUP_FAILURES.tooLarge,
      SetupCarrierFailed: SETUP_FAILURES.other,
    };
    // Finish knows a failed setup command by this text (`SETUP_COMMAND_FAILED` in
    // @lgtmoose/control), to say what `setup: auto` ran (NIC-1384).
    expect(SETUP_FAILURES.failed).toBe("a setup command failed");
    for (const [name, reason] of Object.entries(reasons)) {
      expect(states[name], name).toEqual({
        Type: "Pass",
        Parameters: { Error: reason },
        ResultPath: "$.error",
        Next: "FinishFailed",
      });
      // Finish records it as "the run failed (<reason>) ...": within its 100 characters.
      expect(reason.length).toBeLessThan(100);
    }
    for (const name of ["PresignSetup", "StartSetup"]) {
      expect(states[name]?.Catch).toEqual([
        { ErrorEquals: ["States.ALL"], Next: "FinishFailed", ResultPath: "$.error" },
      ]);
    }
  });

  it("threads tenantId and LGTMOOSE_JOB through Presign, Finish, and FinishFailed in multi-tenant Cloud mode", () => {
    const cloud = synth(
      parseDeployConfig({
        ...base,
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
        profile: "cloud",
        verify,
      }),
    );
    const [found] = ofType(cloud, "Lgtmoose-Workflow", "AWS::StepFunctions::StateMachine").filter(
      ([id]) => id.startsWith("VerifyWorkflowStateMachine"),
    );
    const states = definitionOf(found?.[1]).States;
    expect(states.Presign?.Parameters).toMatchObject({
      action: "verify-run",
      "tenantId.$": "$$.Execution.Input.tenantId",
    });
    expect(states.PresignSetup?.Parameters).toMatchObject({
      action: "verify-setup",
      "tenantId.$": "$$.Execution.Input.tenantId",
    });
    for (const step of ["Finish", "FinishFailed"]) {
      expect(JSON.stringify(states[step]?.Parameters)).toContain(
        '{"Name":"LGTMOOSE_JOB","Value.$":"States.JsonToString($$.Execution.Input)"}',
      );
    }
  });
});
