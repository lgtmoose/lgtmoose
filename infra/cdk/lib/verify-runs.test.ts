import { ArnFormat, Stack } from "aws-cdk-lib";
import { PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { Template } from "aws-cdk-lib/assertions";
import {
  VERIFY_RUNS_DEPLOY_LIMITS,
  VERIFY_RUNS_ENV,
  VERIFY_RUNS_ENV_MAX_BYTES,
  SECRET_NAMES,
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

/** Every stack's exports, by name, from every synth: what an `Fn::ImportValue` resolves to. */
const EXPORTS = new Map<string, unknown>();

function synth(
  config: DeployConfig,
  tweak?: (stacks: ReturnType<typeof buildApp>) => void,
): Record<string, Resources> {
  const stacks = buildApp(config, appWithoutBundling());
  tweak?.(stacks);
  return Object.fromEntries(
    Object.entries(stacks).flatMap(([name, stack]) =>
      stack === undefined || name === "app" ? [] : [[name, templateOf(stack as Stack)]],
    ),
  );
}

function templateOf(stack: Stack): Resources {
  const json = Template.fromStack(stack).toJSON() as {
    Resources: Resources;
    Outputs?: Record<string, { Value: unknown; Export?: { Name?: unknown } }>;
  };
  for (const output of Object.values(json.Outputs ?? {})) {
    if (typeof output.Export?.Name === "string") EXPORTS.set(output.Export.Name, output.Value);
  }
  return json.Resources;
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

type Statement = {
  Effect?: string;
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: unknown;
  NotResource?: unknown;
};

/** Where every verify secret's name starts (`SECRET_NAMES.verifyEnvironment`). */
const VERIFY_PREFIX = SECRET_NAMES.verifyEnvironment("acme/web", "staging").replace(
  /acme\/web\/staging$/,
  "",
);

/** One ARN segment of any value (a partition, region or account): no `:` in it. */
const SEGMENT = Symbol("segment");
/** How every verify secret's ARN starts, whatever its partition, region, account and name. */
const VERIFY_ARN_START: (string | typeof SEGMENT)[] = [
  ..."arn:".split(""),
  SEGMENT,
  ...":secretsmanager:".split(""),
  SEGMENT,
  ":",
  SEGMENT,
  ...`:secret:${VERIFY_PREFIX}`.split(""),
];

/**
 * Whether IAM pattern `glob` matches some verify secret's ARN: some string that starts as one
 * does. `*` matches any run of characters, `?` any one. After that start, the rest of the
 * pattern must match the rest of a secret's name, which never holds a `:`; anything else there is
 * taken to be matchable (fail closed).
 */
function couldMatchVerifyArn(glob: string): boolean {
  const memo = new Map<string, boolean>();
  const walk = (g: number, t: number): boolean => {
    const key = `${g},${t}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    memo.set(key, false);
    const c = glob[g];
    const want = VERIFY_ARN_START[t];
    let result: boolean;
    if (want === undefined) result = !glob.slice(g).includes(":");
    else if (c === undefined) result = false;
    else if (want === SEGMENT) {
      // The segment ends here, or takes this character (any but `:`; a `*` may take several).
      result = walk(g, t + 1) || (c !== ":" && walk(g + 1, t));
    } else if (c === "*") {
      // Matches nothing more, or this character of the start too.
      result = walk(g + 1, t) || walk(g, t + 1);
    } else {
      result = (c === "?" || c === want) && walk(g + 1, t + 1);
    }
    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

/** Sample verify secrets' ARNs, unlike in every part: an exclusion must match all of them. */
const VERIFY_ARN_SAMPLES = [
  `arn:aws:secretsmanager:us-east-1:${"1".repeat(12)}:secret:${VERIFY_PREFIX}acme/web/staging-AbCdEf`,
  `arn:aws-cn:secretsmanager:cn-north-1:${"2".repeat(12)}:secret:${VERIFY_PREFIX}other/app/qa-x1Y2z3`,
];

/** Whether a statement's resource could be a verify secret: `*`, or an ARN pattern for one. */
function couldBeVerifySecret(resource: unknown): boolean {
  const pattern = render(resource);
  return pattern === "*" || couldMatchVerifyArn(pattern);
}

/** Pseudo parameters, which hold whatever value the stack is deployed with. */
const PSEUDO = new Set(["AWS::Partition", "AWS::Region", "AWS::AccountId", "AWS::URLSuffix"]);
/** A reference to one resource stands for its one value, which no pattern text matches. */
const OPAQUE = "\u0000";

/** An account ID for the tests: twelve digits, as CDK writes one into an ARN. */
const ACCOUNT = "1".repeat(12);

/**
 * A policy's resource as the text IAM matches: a reference to a resource is that one value, a
 * pseudo parameter any value, and anything else this can't resolve (`Fn::If`, `Fn::Select`,
 * `Fn::ImportValue`, `Fn::Sub` with its own variables...) `*`: it fails closed.
 */
function render(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return "*";
  const node = value as Record<string, unknown>;
  const keys = Object.keys(node);
  if (keys.length !== 1) return "*";
  if (typeof node.Ref === "string") return PSEUDO.has(node.Ref) ? "*" : OPAQUE;
  if (Array.isArray(node["Fn::GetAtt"])) return OPAQUE;
  // Another stack's export, as that stack writes it; one this test hasn't seen, `*`.
  const imported = node["Fn::ImportValue"];
  if (typeof imported === "string" && EXPORTS.has(imported)) return render(EXPORTS.get(imported));
  const join = node["Fn::Join"];
  if (Array.isArray(join) && typeof join[0] === "string" && Array.isArray(join[1])) {
    return (join[1] as unknown[]).map(render).join(join[0]);
  }
  const sub = node["Fn::Sub"];
  if (typeof sub === "string") {
    // As `Ref` and `Fn::GetAtt`: a pseudo parameter any value, a resource's its one value.
    return sub.replace(/\$\{([^}]+)\}/g, (_, name: string) => (PSEUDO.has(name) ? "*" : OPAQUE));
  }
  return "*";
}

/** One character of an IAM pattern as regex source: `*` and `?` are wildcards. */
function patternChar(c: string): string {
  if (c === "*") return "[\\s\\S]*";
  if (c === "?") return "[\\s\\S]";
  return c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Whether an IAM pattern (`*` and `?` wildcards, case as given) matches `text`. */
function iamMatches(pattern: string, text: string, ignoreCase = false): boolean {
  const source = pattern.split("").map(patternChar).join("");
  return new RegExp(`^${source}$`, ignoreCase ? "i" : "").test(text);
}

function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * Every allowed statement, in any IAM policy, managed policy or role in the templates, that
 * grants `secretsmanager:GetSecretValue` on `*` or on a resource a verify secret's ARN matches.
 */
function verifySecretReads(stacks: Record<string, Resources>): Statement[] {
  const documents = Object.values(stacks)
    .flatMap((resources) => Object.values(resources))
    .flatMap((resource) => {
      const props = resource.Properties;
      if (resource.Type === "AWS::IAM::Policy" || resource.Type === "AWS::IAM::ManagedPolicy") {
        return [props.PolicyDocument];
      }
      if (resource.Type === "AWS::IAM::Role") {
        return list(props.Policies).map((p) => (p as { PolicyDocument: unknown }).PolicyDocument);
      }
      return [];
    });
  const read = "secretsmanager:GetSecretValue";
  return documents
    .flatMap((document) => list((document as { Statement?: unknown }).Statement) as Statement[])
    .filter((statement) => statement.Effect === "Allow")
    .filter((statement) =>
      statement.NotAction === undefined
        ? list(statement.Action).some((action) => iamMatches(String(action), read, true))
        : !list(statement.NotAction).some((action) => iamMatches(String(action), read, true)),
    )
    .filter((statement) => {
      if (statement.NotResource !== undefined) {
        // Allowed on everything but these: only an exclusion of verify secrets keeps them out.
        return !list(statement.NotResource).some((r) => {
          const pattern = render(r);
          return VERIFY_ARN_SAMPLES.every((arn) => iamMatches(pattern, arn));
        });
      }
      return list(statement.Resource).some(couldBeVerifySecret);
    });
}

/** AWS managed policies a role may have: Lambda's logging and VPC access, which read no secret. */
const ALLOWED_MANAGED_POLICIES = new Set([
  "service-role/AWSLambdaBasicExecutionRole",
  "service-role/AWSLambdaVPCAccessExecutionRole",
]);

/**
 * Every managed policy attached to a role that isn't on the allow-list: an AWS one such as
 * SecretsManagerReadWrite, AdministratorAccess or ReadOnlyAccess reads every secret, and its
 * statements aren't in the templates to scan.
 */
function unexpectedManagedPolicies(stacks: Record<string, Resources>): string[] {
  return Object.values(stacks)
    .flatMap((resources) => Object.values(resources))
    .filter((resource) => resource.Type === "AWS::IAM::Role")
    .flatMap((role) => list(role.Properties.ManagedPolicyArns).map(render))
    .filter((arn) => {
      const name = /^arn:[^:]+:iam::aws:policy\/(.+)$/.exec(arn)?.[1];
      return name === undefined || !ALLOWED_MANAGED_POLICIES.has(name);
    });
}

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
    // No statement reads a verify secret through a wildcard either, on or off.
    expect(verifySecretReads(on)).toEqual([]);
    expect(verifySecretReads(off)).toEqual([]);
    expect(unexpectedManagedPolicies(on)).toEqual([]);
    expect(unexpectedManagedPolicies(off)).toEqual([]);
    expect(all.split(HOST).length - 1).toBe(1);
  });

  it("catches a wildcard grant that could read a verify environment", () => {
    const arn = (name: string) => ({
      "Fn::Join": [
        "",
        [
          "arn:",
          { Ref: "AWS::Partition" },
          ":secretsmanager:",
          { Ref: "AWS::Region" },
          ":",
          { Ref: "AWS::AccountId" },
          `:secret:${name}`,
        ],
      ],
    });
    const policy = (statement: Statement): Resources => ({
      Grant: {
        Type: "AWS::IAM::Policy",
        Properties: { PolicyDocument: { Statement: [statement] } },
      },
    });
    const reads = (statement: Statement) => verifySecretReads({ extra: policy(statement) });
    const get = "secretsmanager:GetSecretValue";
    // Each of these could read lgtmoose/verify/...
    for (const statement of [
      { Effect: "Allow", Action: get, Resource: "*" },
      { Effect: "Allow", Action: get, Resource: arn("lgtmoose/*") },
      { Effect: "Allow", Action: "secretsmanager:*", Resource: arn("lgtmoose/verify/*") },
      { Effect: "Allow", Action: "*", Resource: arn("*") },
      {
        Effect: "Allow",
        Action: [get],
        Resource: { "Fn::Sub": "arn:${AWS::Partition}:secretsmanager:*:*:secret:*" },
      },
      { Effect: "Allow", NotAction: "s3:*", Resource: "*" },
      // A pattern no single sample would show: another repository, by a wildcard mid-name.
      {
        Effect: "Allow",
        Action: get,
        Resource: `arn:aws:secretsmanager:eu-west-1:${ACCOUNT}:secret:lgtmoose/ve*/other/*`,
      },
      { Effect: "Allow", Action: get, Resource: arn("lgtmoose/verif?/*") },
      // Intrinsics this can't resolve fail closed.
      { Effect: "Allow", Action: get, Resource: { "Fn::If": ["Cond", arn("x"), arn("y")] } },
      {
        Effect: "Allow",
        Action: get,
        Resource: { "Fn::Sub": ["arn:aws:secretsmanager:*:*:secret:${Name}", { Name: "x" }] },
      },
      {
        Effect: "Allow",
        Action: get,
        Resource: { "Fn::Select": [0, { "Fn::Split": [",", "a,b"] }] },
      },
      { Effect: "Allow", Action: get, Resource: { "Fn::ImportValue": "SomeExport" } },
      // Everything but one repository's: the others' still.
      { Effect: "Allow", Action: get, NotResource: arn("lgtmoose/verify/acme/web/*") },
      // As a concrete stack env writes it: the region and account as text.
      {
        Effect: "Allow",
        Action: get,
        Resource: `arn:aws:secretsmanager:eu-west-1:${ACCOUNT}:secret:lgtmoose/*`,
      },
      {
        Effect: "Allow",
        Action: get,
        Resource: {
          "Fn::Join": [
            "",
            ["arn:", { Ref: "AWS::Partition" }, `:secretsmanager:ap-south-1:${ACCOUNT}:secret:*`],
          ],
        },
      },
    ] satisfies Statement[]) {
      expect(reads(statement)).toEqual([statement]);
    }
    // In a role's inline policy too.
    const inline: Resources = {
      Role: {
        Type: "AWS::IAM::Role",
        Properties: {
          Policies: [
            { PolicyDocument: { Statement: [{ Effect: "Allow", Action: get, Resource: "*" }] } },
          ],
        },
      },
    };
    expect(verifySecretReads({ extra: inline })).toHaveLength(1);
    // ...and these can't.
    for (const statement of [
      { Effect: "Deny", Action: get, Resource: "*" },
      { Effect: "Allow", Action: "secretsmanager:DescribeSecret", Resource: "*" },
      { Effect: "Allow", Action: get, Resource: arn("lgtmoose/person/*") },
      { Effect: "Allow", Action: get, Resource: { Ref: "ProviderSecret" } },
      {
        Effect: "Allow",
        Action: get,
        Resource: `arn:aws:secretsmanager:eu-west-1:${ACCOUNT}:secret:lgtmoose/person/*`,
      },
      { Effect: "Allow", Action: get, Resource: arn("lgtmoose/ver/*") },
      { Effect: "Allow", Action: get, Resource: { "Fn::GetAtt": ["ProviderSecret", "Arn"] } },
      // Allowed on everything but every verify secret: none of them.
      {
        Effect: "Allow",
        Action: get,
        NotResource: "arn:*:secretsmanager:*:*:secret:lgtmoose/verify/*",
      },
    ] satisfies Statement[]) {
      expect(reads(statement)).toEqual([]);
    }
    // A role with an AWS managed policy that reads secrets, or any not on the allow-list.
    const managed = (arns: unknown[]): Record<string, Resources> => ({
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
      expect(unexpectedManagedPolicies(managed([aws(name)]))).toEqual([
        `arn:*:iam::aws:policy/${name}`,
      ]);
    }
    expect(unexpectedManagedPolicies(managed([{ Ref: "SomeManagedPolicy" }]))).toHaveLength(1);
    expect(
      unexpectedManagedPolicies(managed([aws("service-role/AWSLambdaBasicExecutionRole")])),
    ).toEqual([]);
  });

  it("finds no such grant in other config shapes, and finds one as a concrete env writes it", () => {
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
        const stacks = synth(config);
        expect(verifySecretReads(stacks)).toEqual([]);
        expect(unexpectedManagedPolicies(stacks)).toEqual([]);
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
      const found = verifySecretReads(granted);
      expect(found).toHaveLength(1);
      expect(JSON.stringify(found)).toContain(`eu-west-1:${ACCOUNT}:secret:lgtmoose/*`);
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
