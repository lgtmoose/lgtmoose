import { Template } from "aws-cdk-lib/assertions";
import {
  DEFAULT_COOLDOWN_MS,
  EXECUTION_HISTORY_LIMIT,
  PERSON_ATTEMPT_EVENTS,
  PERSON_LIMITED_ROUNDS,
  PERSON_ROUND_EVENTS,
  PERSON_EVENT_BUDGET,
  personChainEvents,
  personalBatchPlan,
  personWaitEvents,
  PERSON_SECRET_PREFIX,
  parseDeployConfig,
  type DeployConfigInput,
} from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { ARTIFACT_RETENTION_DAYS } from "./data-stack.js";
import {
  HANDOFF_PREFIX,
  PERSON_LEASE_PREFIX,
  PERSON_REFRESH_PREFIX,
  PERSON_WAITED_PREFIX,
} from "@lgtmoose/pipeline";
import { environmentBytes } from "./lambda.js";
import { appWithoutBundling } from "./test-utils.js";

/** PR authors' own Claude tokens in the CDK app (NIC-1230). */

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;
type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};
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
  MaxConcurrency?: number;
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

/**
 * A Choice state as Step Functions runs it: the first rule that holds, else the default. A
 * BooleanEquals on a path that isn't there fails the execution (States.Runtime), so it throws.
 */
type Rule = Record<string, unknown> & { Next?: string };
const read = (input: Record<string, unknown>, path: string) =>
  path
    .replace(/^\$\./, "")
    .split(".")
    .reduce<unknown>(
      (at, key) =>
        at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined,
      input,
    );
const holds = (rule: Rule, input: Record<string, unknown>): boolean => {
  if (Array.isArray(rule.And)) return (rule.And as Rule[]).every((r) => holds(r, input));
  if (Array.isArray(rule.Or)) return (rule.Or as Rule[]).some((r) => holds(r, input));
  if (rule.Not !== undefined) return !holds(rule.Not as Rule, input);
  const value = read(input, rule.Variable as string);
  if ("IsPresent" in rule) return (value !== undefined) === rule.IsPresent;
  if ("NumericLessThan" in rule) {
    if (typeof value !== "number") throw new Error(`States.Runtime: ${String(rule.Variable)}`);
    return value < (rule.NumericLessThan as number);
  }
  if ("BooleanEquals" in rule) {
    if (value === undefined) throw new Error(`States.Runtime: ${String(rule.Variable)}`);
    return value === rule.BooleanEquals;
  }
  if ("NumericLessThan" in rule) {
    if (value === undefined) throw new Error(`States.Runtime: ${String(rule.Variable)}`);
    return Number(value) < Number(rule.NumericLessThan);
  }
  throw new Error(`unhandled rule ${JSON.stringify(rule)}`);
};
function nextOf(choice: State | undefined, input: Record<string, unknown>): string | undefined {
  return ((choice?.Choices ?? []) as Rule[]).find((r) => holds(r, input))?.Next ?? choice?.Default;
}

/**
 * Where a batch goes from `start`, through Choices and Passes (whose results it doesn't apply),
 * until the shared chain (`Attempt`), a personal provider (`Listed-…`) or the wait (`PersonalWait?`).
 */
function follow(
  states: Record<string, State>,
  start: string,
  input: Record<string, unknown>,
): string | undefined {
  let name: string | undefined = start;
  for (let step = 0; step < 10 && name !== undefined; step += 1) {
    if (name === "Attempt" || name === "PersonalWait?" || name.startsWith("Listed-")) return name;
    const state: State | undefined = states[name];
    if (state?.Type === "Choice") name = nextOf(state, input);
    else if (state?.Type === "Pass") name = state.Next;
    else return name;
  }
  return name;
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

  // A sandbox writes what the state machine asks for (NIC-2612), so what reads it comes first.
  it("replaces the state machine only after every task definition and Lambda it runs", () => {
    const machineId = Object.keys(s.resources).find(
      (id) => s.resources[id]?.Type === "AWS::StepFunctions::StateMachine",
    )!;
    const before = new Set<string>();
    const follow = (id: string) => {
      const text = JSON.stringify(s.resources[id]);
      for (const other of Object.keys(s.resources)) {
        if (before.has(other) || !text.includes(`"${other}"`)) continue;
        before.add(other);
        follow(other);
      }
    };
    follow(machineId);
    const deployedFirst = [...before].filter((id) =>
      ["AWS::ECS::TaskDefinition", "AWS::Lambda::Function"].includes(s.resources[id]!.Type),
    );
    for (const name of [
      "ControlTask",
      "Sandbox",
      "ReviewPresignFunction",
      "ReviewBrokerFunction",
    ]) {
      expect(deployedFirst.some((id) => id.startsWith(name))).toBe(true);
    }
    // Every sandbox, a person's included.
    const tasks = Object.keys(s.resources).filter(
      (id) => id.startsWith("Sandbox") && s.resources[id]?.Type === "AWS::ECS::TaskDefinition",
    );
    expect(deployedFirst).toEqual(expect.arrayContaining(tasks));
  });

  it("starts the person's sandbox with only the batch's URLs and one switch in its overrides, and no key anywhere in the state", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const branch = items["Attempt-Person-claude-personal"]?.Branches?.[0]?.States ?? {};
    const review = branch["Review-Person-claude-personal"];
    const overrides =
      (
        review?.Parameters?.Overrides as
          { ContainerOverrides: { Environment: { Name: string }[] }[] } | undefined
      )?.ContainerOverrides ?? [];
    expect(overrides).toHaveLength(1);
    expect(overrides.flatMap((o) => o.Environment.map((e) => e.Name))).toEqual([
      "LGTMOOSE_BATCH_URLS",
      "LGTMOOSE_REQUEST_FIGURES",
    ]);
    // Nothing in the state machine names a key that opens a handoff, or the token.
    const machine = JSON.stringify(s.States);
    expect(machine).not.toContain("HANDOFF_KEY");
    expect(machine).not.toContain("handoffKey");
    expect(machine).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    // The presign step asks for the handoff's URLs; the lease and release name the person.
    expect(branch["Presign-Person-claude-personal"]?.Parameters).toMatchObject({ handoff: true });
    expect(branch["Lease-Person-claude-personal"]?.Parameters).toMatchObject({
      action: "acquire-person",
      "userId.$": "$.item.person.userId",
    });
    expect(branch["Release-Person-claude-personal"]?.Parameters).toMatchObject({
      action: "release-person",
      // With the version the batch started with, so a refresh stored over isn't flagged lost.
      lease: {
        "slot.$": "$.personLease.slot",
        "holder.$": "$.personLease.holder",
        "versionId.$": "$.personLease.versionId",
      },
      // What may follow, for the broker to judge a fallback by: here the shared chain.
      follow: {
        shared: true,
        later: [],
        "person.$": "$.item.person",
        "round.$": "$.personRound.n",
        rounds: PERSON_LIMITED_ROUNDS,
        // Whether one used earlier in the round fell back for something else.
        "fellBack.$": "$.personOther.fellBack",
      },
    });
    // A failed task gives the lease back too.
    expect(branch["Review-Person-claude-personal"]?.Catch?.[0]?.Next).toBe(
      "ReleaseAfterFailure-Person-claude-personal",
    );
    // A release that keeps failing after it judged a limit still counts as a limit.
    expect(
      branch["Release-Person-claude-personal"]?.Catch?.map((c) => [c.ErrorEquals, c.Next]),
    ).toEqual([
      [["Lgtmoose.PersonReleaseLimited"], "OutcomeUnknownLimited-Person-claude-personal"],
      [["States.ALL"], "OutcomeUnknown-Person-claude-personal"],
    ]);
    expect(branch["OutcomeUnknownLimited-Person-claude-personal"]).toMatchObject({
      Result: { fallback: true, limited: true },
      ResultPath: "$.personOutcome",
    });
    expect(branch["OutcomeUnknown-Person-claude-personal"]).toMatchObject({
      Result: { fallback: true, limited: false },
    });
  });

  it("tries the author's token first, and falls back to the provider chain", () => {
    const { States } = s;
    // Each batch as prepare listed it: one without `person` (a bot, a fork, someone else's
    // explain) goes straight to the chain.
    expect(States.Batches?.ItemSelector).toMatchObject({ "item.$": "$$.Map.Item.Value" });
    expect(States["Superseded?"]?.Default).toBe("Batches");
    const items = States.Batches?.ItemProcessor?.States ?? {};
    expect(items["Personal?"]).toMatchObject({
      Choices: [
        // Past prepare's cap on personal chains, a strict batch ends waiting on its author.
        { Next: "PersonalExhausted" },
        {
          And: [
            { Variable: "$.item.person.userId", IsPresent: true },
            { Variable: "$.item.person.providers", IsPresent: true },
          ],
          Next: "PersonalStart",
        },
      ],
      Default: "Attempt",
    });
    // Only when prepare listed the provider for the author.
    expect(items["Listed-Person-claude-personal"]?.Parameters).toEqual({
      "has.$": "States.ArrayContains($.item.person.providers, 'claude-personal')",
    });
    expect(items["Has-Person-claude-personal?"]).toMatchObject({
      Default: "PersonalWait?",
    });
    // A busy token is waited for 5 minutes: every 30 s, 10 times, with no jitter or backoff to
    // shorten or stretch it (as under docker compose).
    const lease =
      items["Attempt-Person-claude-personal"]?.Branches?.[0]?.States[
        "Lease-Person-claude-personal"
      ];
    const busy = lease?.Retry?.find((r) => r.ErrorEquals.includes("Lgtmoose.CredentialBusy")) as
      Record<string, unknown> | undefined;
    expect(busy).toMatchObject({ MaxAttempts: 10, IntervalSeconds: 30, BackoffRate: 1 });
    expect(busy?.JitterStrategy ?? "NONE").toBe("NONE");
    expect(busy).not.toHaveProperty("MaxDelaySeconds");
    expect(Number(busy?.IntervalSeconds) * Number(busy?.MaxAttempts)).toBe(300);
    // A limit, a refusal or no usable output: on, then the provider chain (Bedrock here) unless
    // prepare said to wait. The deprecated config never waits (`access.whenLimited` is shared).
    expect(items["Attempt-Person-claude-personal"]?.Next).toBe("FallBack-Person-claude-personal?");
    expect(items["FallBack-Person-claude-personal?"]).toMatchObject({
      Choices: [
        // Another of the author's accounts can take it (NIC-2618): personal-accounts.test.ts.
        { Next: "Again-Person-claude-personal" },
        { Next: "MarkLimited-Person-claude-personal" },
        // Stored but not usable now: as a limit for the wait, but it ends a "wait" round.
        { Next: "UnusableWaits-Person-claude-personal" },
        // The credential that was used fell back for another reason.
        { Next: "FellBack-Person-claude-personal" },
        // Nothing stored: noted (the batch waits on the author for one), then on.
        {
          Variable: "$.personal.fallback",
          BooleanEquals: true,
          Next: "NotStored-Person-claude-personal",
        },
      ],
      Default: "BatchDone-Person-claude-personal",
    });
    expect(items["NotStored-Person-claude-personal"]).toMatchObject({
      Result: { waits: true },
      ResultPath: "$.personWaits",
      Next: "PersonalWait?",
    });
    expect(items["PersonalWait?"]).toMatchObject({ Default: "Attempt" });
    // No token stored: straight on.
    const branch = items["Attempt-Person-claude-personal"]?.Branches?.[0]?.States ?? {};
    expect(branch["Token-Person-claude-personal?"]).toMatchObject({
      Default: "NoToken-Person-claude-personal",
    });
    // A slot that never came free is recorded, then the chain; any other failure, the chain.
    expect(
      items["Attempt-Person-claude-personal"]?.Catch?.map((c) => [c.ErrorEquals, c.Next]),
    ).toEqual([
      [["Lgtmoose.CredentialBusy"], "Busy-Person-claude-personal"],
      [["Lgtmoose.SandboxFailed"], "FellBack-Person-claude-personal"],
      [["States.ALL"], "LeaseFailed-Person-claude-personal"],
    ]);
    // The lease step failed for good: noted, then on (the only one: the wait choice).
    expect(items["LeaseFailed-Person-claude-personal"]).toMatchObject({
      Result: { failed: true },
      ResultPath: "$.personLeaseFailed",
      Next: "LeaseFailed-Person-claude-personal?",
    });
    expect(follow(items, "LeaseFailed-Person-claude-personal", { item: { person: {} } })).toBe(
      "PersonalWait?",
    );
    expect(items["FellBack-Person-claude-personal"]).toMatchObject({
      Result: { fellBack: true },
      ResultPath: "$.personOther",
    });
    expect(items["Busy-Person-claude-personal"]?.Next).toBe("MarkLimited-Person-claude-personal");
    expect(items["MarkLimited-Person-claude-personal"]?.Next).toBe("Stay-Person-claude-personal?");
    expect(items["Stay-Person-claude-personal?"]).toMatchObject({
      Choices: [{ Next: "Attempt" }, { Next: "PersonalWait?" }],
      Default: "PersonalWait?",
    });
  });

  it("grants and expires exactly the prefixes the broker writes, as @lgtmoose/pipeline names them", () => {
    const granted = (prefix: string) =>
      Object.entries(s.resources)
        .filter(([, r]) => r.Type === "AWS::IAM::Role")
        .filter(([id]) =>
          s
            .roleStatements(id)
            .some((st) => st.Effect === "Allow" && JSON.stringify(st.Resource).includes(prefix)),
        )
        .map(([id]) => id.replace(/[0-9A-F]{8}$/, ""));
    expect(granted(`${PERSON_LEASE_PREFIX}*`)).toEqual([expect.stringContaining("BrokerFunction")]);
    const data = Template.fromStack(s.stacks.data).toJSON().Resources as Resources;
    const rules = Object.values(data)
      .filter((r) => r.Type === "AWS::S3::Bucket")
      .flatMap(
        (r) =>
          (
            r.Properties.LifecycleConfiguration as
              { Rules?: { Prefix?: string; ExpirationInDays?: number }[] } | undefined
          )?.Rules ?? [],
      );
    // A handoff nobody deleted goes after a day. A refreshed sign-in is kept as long as a run's
    // objects, so the next lease can still store one the release couldn't.
    expect(rules).toContainEqual(
      expect.objectContaining({ Prefix: HANDOFF_PREFIX, ExpirationInDays: 1 }),
    );
    expect(rules).toContainEqual(
      expect.objectContaining({
        Prefix: PERSON_REFRESH_PREFIX,
        ExpirationInDays: ARTIFACT_RETENTION_DAYS,
      }),
    );
    // A run's waited-out markers go after two days, under their own prefix: no rule but the
    // bucket's own retention reaches a person's leases or cooldowns.
    expect(rules).toContainEqual(
      expect.objectContaining({ Prefix: PERSON_WAITED_PREFIX, ExpirationInDays: 2 }),
    );
    expect(PERSON_WAITED_PREFIX.startsWith(PERSON_LEASE_PREFIX)).toBe(true);
    const short = rules.filter(
      (rule) =>
        rule.Prefix !== undefined && (rule.ExpirationInDays ?? Infinity) < ARTIFACT_RETENTION_DAYS,
    );
    for (const rule of short) {
      expect(PERSON_LEASE_PREFIX.startsWith(rule.Prefix!)).toBe(false);
    }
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

  it("keeps a person's refreshed sign-in from the control task: the presigner PUTs, the broker reads", () => {
    const grants = Object.entries(s.resources)
      .filter(([, r]) => r.Type === "AWS::IAM::Role")
      .flatMap(([id]) =>
        s
          .roleStatements(id)
          .filter((st) => JSON.stringify(st.Resource).includes(PERSON_REFRESH_PREFIX))
          .map((st) => ({ id, effect: st.Effect, actions: actions([st]).sort() })),
      );
    const allowed = grants.filter((grant) => grant.effect === "Allow");
    expect(allowed).toHaveLength(2);
    expect(allowed.find((grant) => grant.id.includes("PresignerRole"))?.actions).toEqual([
      "s3:PutObject",
    ]);
    expect(allowed.find((grant) => grant.id.includes("BrokerFunction"))?.actions).toEqual([
      "s3:DeleteObject",
      "s3:GetObject",
    ]);
    // The control task reads and writes the whole bucket otherwise.
    expect(PERSON_REFRESH_PREFIX.startsWith("runs/")).toBe(false);
    expect(
      grants.some(
        (grant) =>
          grant.effect === "Deny" &&
          grant.id.startsWith("ControlTaskTaskRole") &&
          grant.actions.includes("s3:*"),
      ),
    ).toBe(true);
  });

  it("names eligible authors in the control task, gives the broker two slots per person, and reaches Claude's API", () => {
    expect(JSON.stringify(s.resources)).toContain("LGTMOOSE_PERSONAL_PROVIDERS");
    const broker = Object.values(s.resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Environment ?? {}).includes("LGTMOOSE_LEASE_TTL_SECONDS"),
    );
    const env = broker?.Properties.Environment as
      { Variables: Record<string, unknown> } | undefined;
    expect(env?.Variables).toMatchObject({ LGTMOOSE_CREDENTIALS: "{}" });
    // The deprecated config's personal Claude provider, at its default two slots.
    const chain = JSON.parse(String(env?.Variables.LGTMOOSE_PERSONAL_PROVIDERS)) as {
      providers: { id: string; credentials?: string; concurrency?: number }[];
      personalCredentials: { claude: boolean; concurrency: number };
    };
    expect(chain.personalCredentials).toMatchObject({ claude: true, concurrency: 2 });
    expect(env?.Variables).toHaveProperty("LGTMOOSE_HANDOFF_KMS_KEY");
    expect(JSON.stringify(Template.fromStack(s.proxy).toJSON())).toContain("api.anthropic.com");
  });

  it("seals handoffs with a KMS key only the personal sandbox role may decrypt, under the handoff context", () => {
    s.template.resourceCountIs("AWS::KMS::Key", 1);
    s.template.hasResourceProperties("AWS::KMS::Key", { EnableKeyRotation: true });
    const kmsGrants = Object.entries(s.resources)
      .filter(([, r]) => r.Type === "AWS::IAM::Role")
      .flatMap(([id]) =>
        s
          .roleStatements(id)
          .filter((st) => st.Effect === "Allow" && actions([st]).some((a) => a.startsWith("kms:")))
          .map((st) => ({ id, actions: actions([st]), condition: st.Condition })),
      );
    const decrypters = kmsGrants.filter((g) =>
      g.actions.some((a) => a === "kms:Decrypt" || a === "kms:*"),
    );
    // Exactly one role may decrypt: the personal sandbox's task role. Not the control task,
    // the state machine, the presigner, the broker, or any other sandbox. One grant, for the
    // current context only: no handoff sealed before personal providers opens.
    expect(decrypters).toHaveLength(1);
    expect(decrypters[0]?.id).toMatch(/^PersonalSandboxclaudepersonalTaskTaskRole/);
    const encrypters = kmsGrants.filter((g) => g.actions.includes("kms:Encrypt"));
    expect(encrypters.map((g) => g.id)).toHaveLength(1);
    expect(encrypters[0]?.id).toMatch(/BrokerFunction/);
    // Both only with exactly the handoff context's keys, each present; the sandbox only for its
    // own provider's handoffs.
    const context = {
      "ForAllValues:StringEquals": {
        "kms:EncryptionContextKeys": ["run", "batch", "person", "provider"],
      },
      Null: {
        "kms:EncryptionContext:run": "false",
        "kms:EncryptionContext:batch": "false",
        "kms:EncryptionContext:person": "false",
        "kms:EncryptionContext:provider": "false",
      },
    };
    expect(encrypters[0]?.condition).toEqual(context);
    expect(decrypters[0]?.condition).toEqual({
      ...context,
      StringEquals: { "kms:EncryptionContext:provider": "claude-personal" },
    });
    // The sandbox reaches KMS through its VPC endpoint.
    expect(JSON.stringify(Template.fromStack(s.stacks.network).toJSON())).toContain(".kms");
  });

  it("lets the roles that read batch outputs and leases list the bucket, unconditioned, so a missing one is NoSuchKey", () => {
    const listers = Object.entries(s.resources)
      .filter(([, r]) => r.Type === "AWS::IAM::Role")
      .flatMap(([id]) =>
        s
          .roleStatements(id)
          .filter((st) => actions([st]).includes("s3:ListBucket"))
          .map((st) => ({ id, condition: st.Condition })),
      )
      .filter((g) => /PresignerRole|BrokerFunction/.test(g.id));
    expect(listers.map((g) => g.id.replace(/[0-9A-F]{8}$/, "")).sort()).toEqual([
      expect.stringMatching(/BrokerFunction/),
      expect.stringMatching(/PresignerRole/),
    ]);
    // A GetObject request carries no s3:prefix: a prefix condition would never apply to it, and
    // S3 would answer a missing object with AccessDenied.
    for (const lister of listers) expect(lister.condition).toBeUndefined();
  });
});

describe("personal providers (NIC-1230)", () => {
  let s: ReturnType<typeof synth>;
  beforeAll(() => {
    s = synth({
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "api-key"],
        },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      access: { whenMissing: "notify", whenLimited: "next-personal", bots: "shared" },
    });
  }, 120_000);

  it("runs each personal provider in a task definition of its own, named by its provider", () => {
    const envs = Object.values(s.resources)
      .filter(
        (r) =>
          r.Type === "AWS::ECS::TaskDefinition" &&
          JSON.stringify(r.Properties.ContainerDefinitions).includes("LGTMOOSE_CREDENTIAL_SOURCE"),
      )
      .map((r) => {
        const [container] = r.Properties.ContainerDefinitions as {
          Environment: { Name: string; Value: unknown }[];
          Secrets?: unknown;
        }[];
        expect(container?.Secrets).toBeUndefined();
        return Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
      });
    expect(envs.map((env) => [env.LGTMOOSE_PROVIDER, env.LGTMOOSE_HARNESS])).toEqual(
      expect.arrayContaining([
        ["claude", "claude-code"],
        ["codex", "codex"],
      ]),
    );
    expect(envs).toHaveLength(2);
    // Neither is a shared sandbox: those hold a provider's secret.
    expect(JSON.stringify(s.resources)).not.toContain("Sandbox-codexTask");
  });

  it("lets each personal provider's task role open only that provider's handoffs", () => {
    const pins = Object.entries(s.resources)
      .filter(([, r]) => r.Type === "AWS::IAM::Role")
      .flatMap(([id]) =>
        s
          .roleStatements(id)
          .filter((st) => st.Effect === "Allow" && actions([st]).includes("kms:Decrypt"))
          .map((st) => [
            id.match(/^PersonalSandbox(\w+?)TaskTaskRole/)?.[1],
            (st.Condition as { StringEquals?: Record<string, string> } | undefined)?.StringEquals?.[
              "kms:EncryptionContext:provider"
            ],
          ]),
      );
    expect(pins).toEqual(
      expect.arrayContaining([
        ["claude", "claude"],
        ["codex", "codex"],
      ]),
    );
    expect(pins).toHaveLength(2);
  });

  it("tells each personal provider's release which personal providers come after it", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const follow = (id: string) =>
      (
        items[`Attempt-Person-${id}`]?.Branches?.[0]?.States[`Release-Person-${id}`]?.Parameters as
          { follow?: { later?: string[] } } | undefined
      )?.follow?.later;
    expect(follow("codex")).toEqual(["claude"]);
    expect(follow("claude")).toEqual([]);
  });

  it("tries them in config order at positions 0 and 1, then the shared ones from 2", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const lease = (id: string) =>
      items[`Attempt-Person-${id}`]?.Branches?.[0]?.States[`Lease-Person-${id}`]?.Parameters;
    expect(lease("codex")).toMatchObject({ providerId: "codex", position: 0 });
    expect(lease("claude")).toMatchObject({ providerId: "claude", position: 1 });
    expect(items["PersonalRound"]?.Next).toBe("PersonalRoundOther");
    // Each round starts with nothing fell back, nothing waiting and no lease step failed.
    expect(items["PersonalRoundOther"]).toMatchObject({
      Result: { fellBack: false },
      ResultPath: "$.personOther",
      Next: "PersonalRoundWaits",
    });
    expect(items["PersonalRoundWaits"]).toMatchObject({
      Result: { waits: false },
      ResultPath: "$.personWaits",
      Next: "PersonalRoundLease",
    });
    expect(items["PersonalRoundLease"]).toMatchObject({
      Result: { failed: false },
      ResultPath: "$.personLeaseFailed",
      Next: "Listed-Person-codex",
    });
    expect(items["Has-Person-codex?"]).toMatchObject({ Default: "Listed-Person-claude" });
    expect(items.CheckOutcome?.Parameters).toMatchObject({ providerId: "bedrock", position: 2 });
    // A ChatGPT sign-in hands its refresh back, under its own provider's key (not the shared
    // one a shared provider's release reads); an OAuth token has none.
    const presign = (id: string) =>
      items[`Attempt-Person-${id}`]?.Branches?.[0]?.States[`Presign-Person-${id}`]?.Parameters;
    expect(presign("codex")).toMatchObject({
      handoff: true,
      credentialRefresh: true,
      providerId: "codex",
    });
    expect(presign("claude")).not.toHaveProperty("credentialRefresh");
  });

  it("fails synth with a clear error when the broker's environment would pass 4 KB", () => {
    const id = (kind: string, i: number) =>
      `${kind}-${"x".repeat(20)}-${String(i).padStart(2, "0")}`;
    const providers = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: id("shared", i),
        harness: "codex",
        auth: "api-key",
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        id: id("mine", i),
        harness: "codex",
        credentials: "personal",
        auth: ["chatgpt-login", "access-token", "api-key"],
      })),
    ];
    expect(() => synth({ providers } as Partial<DeployConfigInput>)).toThrow(
      /credential broker's environment would be about \d+ bytes, past Lambda's 4096\. Largest: LGTMOOSE_/,
    );
  });

  it("fails synth when the reconcile or dashboard Lambda's environment would pass 4 KB", () => {
    // Personal providers only add to the broker's chain, so long ids and models pass 4 KB
    // wherever the personal providers are read.
    const providers = [
      { id: "bedrock", harness: "claude-code", auth: "bedrock" },
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `mine-${"x".repeat(22)}-${String(i).padStart(2, "0")}`,
        harness: "codex",
        credentials: "personal",
        auth: ["chatgpt-login", "access-token", "api-key"],
      })),
    ];
    let message = "";
    try {
      synth({ providers } as Partial<DeployConfigInput>);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/reconcile Lambda's environment would be about \d+ bytes/);
    expect(message).toMatch(/dashboard API's environment would be about \d+ bytes/);
  });

  it("counts a broker environment's bytes, with values known only at deploy counted high", () => {
    expect(environmentBytes({ A: "abc" })).toBe(4);
    expect(environmentBytes({ B: { Ref: "Bucket" } })).toBe(1 + 256);
    expect(environmentBytes({ C: { "Fn::Join": [":", ["arn", { Ref: "Key" }]] } })).toBe(
      1 + 3 + 256 + 1,
    );
    // The default config's broker fits.
    expect(() => synth()).not.toThrow();
  });

  it("goes on, not fails, when the broker's lease step says none was used", () => {
    // Step Functions fails the execution when a Choice compares a path that isn't there, so
    // each rule that reads `limited` must check it's present first.
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    for (const id of ["codex", "claude"]) {
      const choice = items[`Attempt-Person-${id}`]?.Branches?.[0]?.States[`Token-Person-${id}?`];
      const next = (personLease: Record<string, unknown>, person: Record<string, unknown> = {}) =>
        ((choice?.Choices ?? []) as Rule[]).find((r) => holds(r, { personLease, item: { person } }))
          ?.Next ?? choice?.Default;
      expect(next({ none: "none stored", limited: false })).toBe(`NoToken-Person-${id}`);
      expect(next({ none: "none stored" })).toBe(`NoToken-Person-${id}`);
      expect(next({ none: "cooling down", limited: true })).toBe(`Limited-Person-${id}`);
      expect(next({ slot: 0, holder: "h" })).toBe(`Used-Person-${id}`);
      // Stored but not usable now: under "wait", counts as used, then on as for none.
      const unusable = { none: "cooling down after auth", limited: false, stored: true };
      expect(next(unusable, { stayWhenLimited: true })).toBe(`Unusable-Person-${id}`);
      // And under "shared": the shared chain, never the next personal provider.
      expect(next(unusable, { moveOnWhenLimited: true })).toBe(`Unusable-Person-${id}`);
      // Otherwise as for none: it didn't run, so it doesn't stop a wait for the others.
      expect(next(unusable)).toBe(`NoToken-Person-${id}`);
      expect(next(unusable, { waitWhenLimited: true })).toBe(`NoToken-Person-${id}`);
      expect(next({ none: "cooling down after plan_limit", limited: true, stored: true })).toBe(
        `Limited-Person-${id}`,
      );
    }
  });

  it("waits for a slot, a bounded number of rounds, when prepare says to and one was limited", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const authorOnly = {
      And: [
        { Variable: "$.item.person.waitWhenLimited", IsPresent: true },
        { Variable: "$.item.person.waitWhenLimited", BooleanEquals: true },
      ],
    };
    expect(items["PersonalWait?"]).toMatchObject({
      Choices: [
        {
          And: [
            authorOnly,
            { Variable: "$.personLimited.limited", BooleanEquals: true },
            // Not when one fell back for another reason: it won't do better after a wait.
            { Variable: "$.personOther.fellBack", BooleanEquals: false },
            // Not past prepare's wait cap (`onePass`): that batch tries once.
            {
              Not: {
                And: [
                  { Variable: "$.item.person.onePass", IsPresent: true },
                  { Variable: "$.item.person.onePass", BooleanEquals: true },
                ],
              },
            },
          ],
          Next: "PersonalWaitCheck",
        },
        // One of theirs was used and failed for another reason: failed, never the shared ones.
        {
          And: [authorOnly, { Variable: "$.personOther.fellBack", BooleanEquals: true }],
          Next: "PersonalFailed",
        },
        // Every lease step that ran failed, and nothing else waits on them: failed too.
        {
          And: [
            authorOnly,
            { Variable: "$.personLeaseFailed.failed", IsPresent: true },
            { Variable: "$.personLeaseFailed.failed", BooleanEquals: true },
            { Variable: "$.personLimited.limited", BooleanEquals: false },
            { Variable: "$.personWaits.waits", BooleanEquals: false },
          ],
          Next: "PersonalFailed",
        },
        // The rounds spent, or nothing of theirs usable now: waits on them, never the shared ones.
        { ...authorOnly, Next: "PersonalExhausted" },
      ],
      // Only a batch that doesn't wait (`whenLimited: "shared"`, the deprecated config) goes on.
      Default: "Attempt",
    });
    // The broker says whether to wait: not after the last round, nor once the run waited the
    // credentials out (`personWaitCheck`). A check that fails falls back on the rounds alone.
    expect(items.PersonalWaitCheck).toMatchObject({
      Type: "Task",
      Parameters: {
        action: "wait-check",
        "userId.$": "$.item.person.userId",
        "providers.$": "$.item.person.providers",
        "runId.$": "$.runId",
        "index.$": "$.index",
        "round.$": "$.personRound.n",
        rounds: PERSON_LIMITED_ROUNDS,
      },
      ResultPath: "$.personWaitCheck",
      Next: "PersonalWaitCheck?",
      Catch: [expect.objectContaining({ Next: "PersonalWaitCheckFailed?" })],
    });
    expect(nextOf(items["PersonalWaitCheck?"], { personWaitCheck: { wait: true } })).toBe(
      "PersonalWait",
    );
    // No wait (the rounds spent, or the run waited them out): waiting on the author, never
    // the shared chain.
    expect(nextOf(items["PersonalWaitCheck?"], { personWaitCheck: { wait: false } })).toBe(
      "PersonalExhausted",
    );
    const checkFailed = items["PersonalWaitCheckFailed?"];
    expect(nextOf(checkFailed, { personRound: { n: 0 } })).toBe("PersonalWait");
    expect(nextOf(checkFailed, { personRound: { n: PERSON_LIMITED_ROUNDS - 1 } })).toBe(
      "PersonalExhausted",
    );
    const round = (fellBack: boolean, waitWhenLimited = true, n = 0) => ({
      item: { person: { waitWhenLimited } },
      personLimited: { limited: true },
      personOther: { fellBack },
      personWaits: { waits: false },
      personLeaseFailed: { failed: false },
      personRound: { n },
    });
    expect(nextOf(items["PersonalWait?"], round(false))).toBe("PersonalWaitCheck");
    // One limited, another fell back for another reason: no wait. Failed, not waiting on the
    // author, and never the shared chain.
    expect(nextOf(items["PersonalWait?"], round(true))).toBe("PersonalFailed");
    expect(items.PersonalFailed).toMatchObject({ Type: "Pass", End: true });
    // Past the wait cap: one pass, then waiting on the author, never the shared chain.
    const capped = round(false);
    capped.item.person = { waitWhenLimited: true, onePass: true } as typeof capped.item.person;
    expect(nextOf(items["PersonalWait?"], capped)).toBe("PersonalExhausted");
    // The last round with only limits: the check, which records the wait spent and doesn't wait.
    expect(nextOf(items["PersonalWait?"], round(false, true, PERSON_LIMITED_ROUNDS - 1))).toBe(
      "PersonalWaitCheck",
    );
    // A batch that doesn't wait (`whenLimited: "shared"`): the shared chain.
    expect(nextOf(items["PersonalWait?"], round(true, false))).toBe("Attempt");
    // Every lease step failed (the broker's Lambda), nothing limited, busy, unusable or not
    // stored: failed, not waiting on the author, never the shared chain.
    const leaseFailed = (limited: boolean, waits: boolean, waitWhenLimited = true) => ({
      ...round(false, waitWhenLimited),
      personLimited: { limited },
      personWaits: { waits },
      personLeaseFailed: { failed: true },
    });
    expect(nextOf(items["PersonalWait?"], leaseFailed(false, false))).toBe("PersonalFailed");
    // One lease step failed and another was limited: the wait, as for a limit.
    expect(nextOf(items["PersonalWait?"], leaseFailed(true, false))).toBe("PersonalWaitCheck");
    // One failed and another isn't stored or usable now: waiting on the author.
    expect(nextOf(items["PersonalWait?"], leaseFailed(false, true))).toBe("PersonalExhausted");
    // Past prepare's cap on personal chains (`exhausted`), a batch that waits on its author ends
    // waiting on them without trying a credential, never on the shared chain.
    const exhausted = {
      item: {
        person: { userId: 7, providers: ["claude"], waitWhenLimited: true, exhausted: true },
      },
    };
    expect(nextOf(items["Personal?"], exhausted)).toBe("PersonalExhausted");
    expect(
      nextOf(items["Personal?"], {
        item: { person: { userId: 7, providers: ["claude"], waitWhenLimited: true } },
      }),
    ).toBe("PersonalStart");
    // Not waiting on the author: the shared chain, as before.
    expect(nextOf(items["PersonalWait?"], leaseFailed(false, false, false))).toBe("Attempt");
    expect(items.PersonalWait).toMatchObject({ Seconds: 300, Next: "PersonalWaited" });
    // The rounds' waits outlast the longest cooldown for a limit (a used-up plan's hour), so a
    // credential still cooling when the batch first waits gets a try once it's over.
    expect((PERSON_LIMITED_ROUNDS - 1) * 300_000).toBeGreaterThan(DEFAULT_COOLDOWN_MS.plan_limit);
    expect(items.PersonalWaited?.Next).toBe("PersonalRound");
  });

  it("verifies a run that waits on its author on their credentials, deep tier, never on shared ones", () => {
    const verify = s.States.Verify;
    expect(verify?.ItemSelector).toMatchObject({ "item.$": "$$.Map.Item.Value" });
    const items = verify?.ItemProcessor?.States ?? {};
    // Only a batch planVerification named a person for (the run's authorOnly) goes personal.
    expect(items["PersonalVerify?"]).toMatchObject({
      Choices: [{ Next: "PersonalExhaustedVerify" }, { Next: "PersonalStartVerify" }],
      Default: "AttemptVerify",
    });
    expect(items["PersonalRoundVerify"]?.Next).toBe("PersonalRoundOtherVerify");
    expect(items["PersonalRoundOtherVerify"]?.Next).toBe("PersonalRoundWaitsVerify");
    expect(items["PersonalRoundWaitsVerify"]?.Next).toBe("PersonalRoundLeaseVerify");
    expect(items["PersonalRoundLeaseVerify"]?.Next).toBe("Listed-VerifyPerson-codex");
    const branch = (id: string) => items[`Attempt-VerifyPerson-${id}`]?.Branches?.[0]?.States ?? {};
    for (const id of ["codex", "claude"]) {
      expect(branch(id)[`Lease-VerifyPerson-${id}`]?.Parameters).toMatchObject({
        action: "acquire-person",
        providerId: id,
      });
    }
    // The provider's deep-tier model, as the shared verifier chain runs; Codex has no default.
    const environment = (id: string) =>
      JSON.stringify(branch(id)[`Review-VerifyPerson-${id}`]?.Parameters);
    expect(environment("claude")).toContain('{"Name":"LGTMOOSE_MODEL","Value":"opus"}');
    expect(environment("codex")).not.toContain("LGTMOOSE_MODEL");
    // The review batches keep the task definition's model.
    const reviewBranch =
      s.States.Batches?.ItemProcessor?.States["Attempt-Person-claude"]?.Branches?.[0];
    expect(JSON.stringify(reviewBranch?.States["Review-Person-claude"]?.Parameters)).not.toContain(
      "LGTMOOSE_MODEL",
    );
    // Out of the author's credentials: skipped, no output, never the shared chain.
    expect(items["PersonalWaitVerify?"]).toMatchObject({
      Choices: [
        { Next: "PersonalWaitCheckVerify" },
        { Next: "PersonalFailedVerify" },
        { Next: "PersonalFailedVerify" },
        { Next: "PersonalExhaustedVerify" },
      ],
      Default: "AttemptVerify",
    });
    expect(items.PersonalExhaustedVerify).toMatchObject({
      Type: "Task",
      End: true,
      Parameters: { action: "waited-on-author", "runId.$": "$.runId", "index.$": "$.index" },
    });
    // The run-wide wait check, as the review batches have: no wait ends waiting on the author.
    expect(items.PersonalWaitCheckVerify).toMatchObject({
      Parameters: { action: "wait-check" },
      Next: "PersonalWaitCheckVerify?",
    });
    expect(nextOf(items["PersonalWaitCheckVerify?"], { personWaitCheck: { wait: false } })).toBe(
      "PersonalExhaustedVerify",
    );
    expect(nextOf(items["PersonalWaitCheckVerify?"], { personWaitCheck: { wait: true } })).toBe(
      "PersonalWaitVerify",
    );
  });

  it("ends a batch that waits on its author with no output, recorded, not on the shared providers", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    expect(items.PersonalExhausted).toMatchObject({
      Type: "Task",
      End: true,
      Parameters: { action: "waited-on-author", "runId.$": "$.runId", "index.$": "$.index" },
    });
    expect(items.PersonalExhausted).not.toHaveProperty("Next");
    // A record that can't be written still ends the batch, never on the shared providers.
    expect(items.PersonalExhausted?.Catch).toEqual([
      expect.objectContaining({ Next: "PersonalExhaustedUnrecorded" }),
    ]);
    expect(items.PersonalExhaustedUnrecorded).toMatchObject({ Type: "Pass", End: true });
  });

  it("sends a fallback that isn't a limit on to the author's next credential, then the wait choice, never the chain", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const notLimited = (id: string) => {
      const choice = items[`FallBack-Person-${id}?`];
      const rules = (choice?.Choices ?? []) as { Next?: string; And?: unknown }[];
      // The rule without `And` is `fallback` alone: a fallback that isn't a limit.
      return rules.find((rule) => rule.And === undefined)?.Next;
    };
    expect(follow(items, notLimited("codex")!, {})).toBe("Listed-Person-claude");
    expect(follow(items, notLimited("claude")!, {})).toBe("PersonalWait?");
    // A task that failed after the hand-over: the next of theirs, or the wait choice, staying
    // or not; never the chain. There, a batch that waits on its author ends failed.
    for (const person of [{}, { stayWhenLimited: true }]) {
      expect(follow(items, "FellBack-Person-claude", { item: { person } })).toBe("PersonalWait?");
    }
    expect(
      nextOf(items["PersonalWait?"], {
        item: { person: { waitWhenLimited: true } },
        personLimited: { limited: false },
        personOther: { fellBack: true },
        personRound: { n: 0 },
      }),
    ).toBe("PersonalFailed");
  });

  it("lets the broker write a person's secret back, and reaches each provider's hosts", () => {
    const broker = Object.keys(s.resources).find(
      (id) => /BrokerFunction.*Role/.test(id) && s.resources[id]?.Type === "AWS::IAM::Role",
    )!;
    const people = s
      .roleStatements(broker)
      .filter((st) => JSON.stringify(st.Resource).includes(PERSON_SECRET_PREFIX));
    expect(actions(people)).toEqual(
      expect.arrayContaining(["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]),
    );
    const proxy = JSON.stringify(Template.fromStack(s.proxy).toJSON());
    for (const host of ["chatgpt.com", "auth.openai.com", "api.openai.com", "api.anthropic.com"]) {
      expect(proxy).toContain(host);
    }
    // Personal providers have no deployment secret.
    const data = JSON.stringify(Template.fromStack(s.stacks.data).toJSON());
    expect(data).not.toContain("lgtmoose/provider/codex");
  });

  it("gives the dashboard every personal provider, for a row and a form each", () => {
    const dashboard = JSON.stringify(Template.fromStack(s.stacks.dashboard!).toJSON());
    expect(dashboard).toContain('"LGTMOOSE_PERSONAL_CREDENTIALS":"true"');
    expect(dashboard).toContain("LGTMOOSE_PERSONAL_PROVIDERS");
    expect(dashboard).toContain('\\"id\\":\\"codex\\"');
  });
});

describe("personal providers with whenLimited wait (NIC-1230)", () => {
  let s: ReturnType<typeof synth>;
  beforeAll(() => {
    s = synth({
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      access: { whenMissing: "notify", whenLimited: "wait", bots: "shared" },
    });
  }, 120_000);

  it("has a task and an attempt for every personal provider, not just the first", () => {
    const providers = Object.values(s.resources)
      .filter(
        (r) =>
          r.Type === "AWS::ECS::TaskDefinition" &&
          JSON.stringify(r.Properties.ContainerDefinitions).includes("LGTMOOSE_CREDENTIAL_SOURCE"),
      )
      .map((r) => {
        const [container] = r.Properties.ContainerDefinitions as {
          Environment: { Name: string; Value: unknown }[];
        }[];
        return container?.Environment.find((e) => e.Name === "LGTMOOSE_PROVIDER")?.Value;
      });
    expect(providers).toEqual(expect.arrayContaining(["codex", "claude"]));
    expect(providers).toHaveLength(2);
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    expect(items["Attempt-Person-codex"]).toBeDefined();
    expect(items["Attempt-Person-claude"]).toBeDefined();
  });

  it("ends the batch on any other fallback of the credential that was used, never the next or the chain", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const branch = items["Attempt-Person-codex"]?.Branches?.[0]?.States ?? {};
    // Every branch says whether the credential was handed over.
    expect(items["Attempt-Person-codex"]?.Branches?.[0]?.StartAt).toBe("Unused-Person-codex");
    expect(branch["Used-Person-codex"]?.Next).toBe("Presign-Person-codex");
    expect(items["Attempt-Person-codex"]?.ResultSelector).toMatchObject({
      "used.$": "$[0].personUsed.used",
    });
    const used = { personal: { fallback: true, limited: false, used: true } };
    const staying = { item: { person: { stayWhenLimited: true } } };
    // Used and fell back for another reason: the wait choice when staying, else the next. A
    // staying batch always waits on its author, so it ends there, failed, never on the chain.
    expect(follow(items, "FallBack-Person-codex?", { ...used, ...staying })).toBe("PersonalWait?");
    expect(
      nextOf(items["PersonalWait?"], {
        item: { person: { waitWhenLimited: true, stayWhenLimited: true } },
        personLimited: { limited: false },
        personOther: { fellBack: true },
        personRound: { n: 0 },
      }),
    ).toBe("PersonalFailed");
    expect(follow(items, "FallBack-Person-codex?", { ...used, item: { person: {} } })).toBe(
      "Listed-Person-claude",
    );
    // Not used (none stored): on to the next personal provider, even when staying.
    expect(
      follow(items, "FallBack-Person-codex?", {
        personal: { fallback: true, limited: false, used: false },
        ...staying,
      }),
    ).toBe("Listed-Person-claude");
    // A sandbox that failed after the handover is a fallback from it; a lease step that failed
    // used nothing, so the next provider, as under docker compose, but under "wait", which uses
    // only the first the author has, the round ends there.
    expect(items["Attempt-Person-codex"]?.Catch?.map((c) => [c.ErrorEquals, c.Next])).toEqual([
      [["Lgtmoose.CredentialBusy"], "Busy-Person-codex"],
      [["Lgtmoose.SandboxFailed"], "FellBack-Person-codex"],
      [["States.ALL"], "LeaseFailed-Person-codex"],
    ]);
    // Under "wait" the round ends there (failed, never the shared chain); else the next.
    expect(follow(items, "LeaseFailed-Person-codex", staying)).toBe("PersonalWait?");
    expect(follow(items, "LeaseFailed-Person-codex", { item: { person: {} } })).toBe(
      "Listed-Person-claude",
    );
    expect(follow(items, "FellBack-Person-codex", staying)).toBe("PersonalWait?");
  });

  it("ends the personal chain at a stored credential that can't be used now, when staying", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const branch = items["Attempt-Person-codex"]?.Branches?.[0]?.States ?? {};
    expect(branch["Unusable-Person-codex"]).toMatchObject({
      Type: "Pass",
      Result: { used: true, unusable: true },
      ResultPath: "$.personUsed",
      Next: "NoToken-Person-codex",
    });
    // NoToken says fallback, not limited; the branch said used, and unusable.
    const personal = { fallback: true, limited: false, used: true, unusable: true };
    const fallBack = "FallBack-Person-codex?";
    expect(follow(items, fallBack, { personal, item: { person: { stayWhenLimited: true } } })).toBe(
      "PersonalWait?",
    );
    // Not a failure: the batch waits on its author (recorded), never the shared chain.
    expect(
      nextOf(items["PersonalWait?"], {
        item: { person: { waitWhenLimited: true, stayWhenLimited: true } },
        personLimited: { limited: false },
        personOther: { fellBack: false },
        personWaits: { waits: true },
        personLeaseFailed: { failed: true },
        personRound: { n: 0 },
      }),
    ).toBe("PersonalExhausted");
    // It's noted on the way: a lease step that failed for another of theirs doesn't fail it.
    expect(items["UnusableWaits-Person-codex"]).toMatchObject({
      Result: { waits: true },
      ResultPath: "$.personWaits",
      Next: "StayUnusable-Person-codex?",
    });
    expect(follow(items, fallBack, { personal, item: { person: {} } })).toBe(
      "Listed-Person-claude",
    );
  });

  it("waits on a limited one when prepare says to stay, else tries the next", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    expect(items["MarkLimited-Person-codex"]?.Next).toBe("Stay-Person-codex?");
    const limited = (person: object) => follow(items, "Stay-Person-codex?", { item: { person } });
    expect(limited({ stayWhenLimited: true })).toBe("PersonalWait?");
    expect(limited({})).toBe("Listed-Person-claude");
  });

  it("keeps a waiting batch's events within the bound prepare sizes the waiting batches by", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    // At most what one state's events can be, each retry included: a task is entered,
    // scheduled, started, ended and exited, and each retry schedules, starts and fails again.
    const eventsOf = (state: State): number => {
      const retries = (state.Retry ?? []).reduce((sum, r) => sum + (r.MaxAttempts ?? 3), 0);
      if (state.Type === "Task") return 6 + 3 * retries;
      if (state.Type === "Parallel") {
        const branch = (state.Branches ?? [])
          .flatMap((b) => Object.values(b.States))
          .reduce((sum, inner) => sum + eventsOf(inner), 0);
        return 4 + branch;
      }
      return 2;
    };
    for (const id of ["codex", "claude"]) {
      // The longest path through one provider's attempt in a round that goes on waiting: its
      // lease waits for a slot (every retry), then the credential runs and is limited. A path
      // that fails or retries the sandbox falls back, which ends the wait (`personWaitEvents`
      // adds those once). The sandbox's own retries are in it, so one try of each provider
      // without a wait is at most this too (`personChainEvents`).
      const branch = items[`Attempt-Person-${id}`]!.Branches![0]!.States;
      const outer = (name: string) => items[`${name}-Person-${id}`]!;
      const inner = (name: string) => branch[`${name}-Person-${id}`]!;
      const path = [
        outer("Listed"),
        items[`Has-Person-${id}?`]!,
        { ...outer("Attempt"), Retry: [], Branches: [] },
        inner("Unused"),
        inner("Lease"),
        branch[`Token-Person-${id}?`]!,
        inner("Used"),
        { ...inner("Presign"), Retry: [] },
        inner("Review"),
        { ...inner("Release"), Retry: [] },
        items[`FallBack-Person-${id}?`]!,
        outer("MarkLimited"),
        items[`Stay-Person-${id}?`]!,
      ];
      const total = path.reduce((sum, state) => sum + eventsOf(state), 0);
      expect(total).toBeLessThanOrEqual(PERSON_ATTEMPT_EVENTS);
      // Every busy retry is in it.
      expect(eventsOf(inner("Lease"))).toBeGreaterThanOrEqual(30);
    }
    const round = [
      "PersonalRound",
      "PersonalRoundOther",
      "PersonalWait?",
      "PersonalWaitCheck",
      "PersonalWaitCheck?",
      "PersonalWait",
      "PersonalWaited",
    ];
    expect(round.reduce((sum, name) => sum + eventsOf(items[name]!), 0)).toBeLessThanOrEqual(
      PERSON_ROUND_EVENTS,
    );
    // The batches prepare keeps personal, and those it lets wait, stay within the budget, under
    // the history limit.
    for (const providers of [1, 2, 3, 8]) {
      for (const batches of [1, 10, 100, 1000]) {
        const plan = personalBatchPlan(providers, batches);
        const worst =
          plan.waiting * personWaitEvents(providers) +
          (plan.personal - plan.waiting) * personChainEvents(providers);
        expect(worst).toBeLessThanOrEqual(PERSON_EVENT_BUDGET);
      }
    }
    expect(PERSON_EVENT_BUDGET).toBeLessThan(EXECUTION_HISTORY_LIMIT);
  });

  it("sends a limit or refusal straight to the shared chain under whenLimited shared", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    const movingOn = { item: { person: { moveOnWhenLimited: true } } };
    // A limit (or every slot busy): never the next personal provider.
    expect(follow(items, "Stay-Person-codex?", movingOn)).toBe("Attempt");
    // A refusal, or any other fallback from the credential that was used.
    const used = { personal: { fallback: true, limited: false, used: true } };
    expect(follow(items, "FallBack-Person-codex?", { ...used, ...movingOn })).toBe("Attempt");
    expect(follow(items, "FellBack-Person-codex", movingOn)).toBe("Attempt");
    // Stored but not usable now: the shared chain too, never the next personal provider.
    const unusable = { personal: { fallback: true, limited: false, used: true, unusable: true } };
    expect(follow(items, "FallBack-Person-codex?", { ...unusable, ...movingOn })).toBe("Attempt");
    expect(follow(items, "StayUnusable-Person-codex?", { item: { person: {} } })).toBe(
      "Listed-Person-claude",
    );
    // None stored: still the next one, which the author may have.
    const none = { personal: { fallback: true, limited: false, used: false } };
    expect(follow(items, "FallBack-Person-codex?", { ...none, ...movingOn })).toBe(
      "Listed-Person-claude",
    );
  });
});

describe("a deployment with only personal providers, as the config takes (NIC-1230)", () => {
  let s: ReturnType<typeof synth>;
  beforeAll(() => {
    s = synth({
      providers: [
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        {
          id: "claude",
          harness: "claude-code",
          credentials: "personal",
          auth: "oauth-token",
          models: { standard: "sonnet" },
        },
      ],
      roles: { reviewer: "claude" },
    });
  }, 120_000);

  it("synthesizes, with no shared sandbox or provider secret, and a task per personal provider", () => {
    const definitions = Object.values(s.resources).filter(
      (r) => r.Type === "AWS::ECS::TaskDefinition",
    );
    const sandboxes = definitions.filter((r) =>
      JSON.stringify(r.Properties.ContainerDefinitions).includes("LGTMOOSE_HARNESS"),
    );
    expect(
      sandboxes.map((r) =>
        JSON.stringify(r.Properties.ContainerDefinitions).includes("LGTMOOSE_CREDENTIAL_SOURCE"),
      ),
    ).toEqual([true, true]);
    const data = JSON.stringify(Template.fromStack(s.stacks.data).toJSON());
    expect(data).not.toContain("lgtmoose/provider/");
    // The control task describes the reviewer by its personal provider's model.
    expect(JSON.stringify(s.resources)).toContain(
      '"Name":"LGTMOOSE_REVIEWER_MODEL","Value":"sonnet"',
    );
  });

  it("runs batches on the author's own credentials only, and verifies on them too", () => {
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    expect(items["Attempt-Person-claude"]).toBeDefined();
    expect(items["Attempt-Person-codex"]).toBeDefined();
    // Nothing usable of theirs: no shared provider to try, so the batch has no output.
    expect(items["PersonalWait?"]?.Default).toBe("BatchFailed");
    // Every reviewed run here waits on its author (`whenLimited` defaults to next-personal), so
    // its verifier runs on their personal chain (NIC-1239), never on a shared one.
    expect(s.States["Verify?"]).toMatchObject({ Default: "Post" });
    const verify = s.States.Verify?.ItemProcessor?.States ?? {};
    expect(verify["Attempt-VerifyPerson-claude"]).toBeDefined();
    expect(verify["Attempt-VerifyPerson-codex"]).toBeDefined();
    // No shared verifier attempt: only the author's.
    expect(
      Object.keys(verify).filter((id) =>
        /^Attempt(Verify)?-(?!VerifyPerson)|^AttemptVerify$/.test(id),
      ),
    ).toEqual([]);
  });
});

describe("a personal-only deployment whose verifier waits on the author (NIC-1239)", () => {
  let s: ReturnType<typeof synth>;
  beforeAll(() => {
    s = synth({
      providers: [
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: "api-key",
          models: { deep: "codex-deep" },
        },
        {
          id: "claude",
          harness: "claude-code",
          credentials: "personal",
          auth: "oauth-token",
          models: { deep: "opus" },
        },
      ],
      roles: { reviewer: "claude", verifier: "codex" },
      access: { whenMissing: "block", whenLimited: "wait", bots: "skip" },
    });
  }, 120_000);

  it("holds the Verify map to a shared verifier's credential, unless the deployment is personal-only", () => {
    const mixed = synth({
      maxConcurrency: 6,
      providers: [
        { id: "claude", harness: "claude-code", auth: "oauth-token", concurrency: 2 },
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
      ],
    });
    // The shared Claude plan token allows 2 at once, and a shared run's verifier batches use it,
    // so a mixed deployment keeps the limit.
    expect(mixed.States.Verify?.MaxConcurrency).toBe(2);
    // So does one without personal providers.
    const shared = synth({
      maxConcurrency: 6,
      providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token", concurrency: 2 }],
    });
    expect(shared.States.Verify?.MaxConcurrency).toBe(2);
    // A personal-only deployment has no shared verifier: its leases cap the batches.
    expect(s.States.Verify?.MaxConcurrency).toBe(4);
  }, 240_000);

  it("has a Verify map on the author's chain only, verifier first, deep tier", () => {
    expect(s.States.PlanVerification?.Next).toBe("Verify?");
    expect(s.States["Verify?"]).toMatchObject({
      Choices: [{ Next: "Verify" }],
      Default: "Post",
    });
    const verify = s.States.Verify;
    expect(verify?.ItemSelector).toHaveProperty("item.$", "$$.Map.Item.Value");
    const items = verify?.ItemProcessor?.States ?? {};
    // No shared verifier provider: a batch without `person` has no output.
    expect(items["PersonalVerify?"]).toMatchObject({
      Choices: [{ Next: "PersonalExhaustedVerify" }, { Next: "PersonalStartVerify" }],
      Default: "BatchFailedVerify",
    });
    expect(items.BatchFailedVerify).toMatchObject({ Type: "Pass", End: true });
    expect(items["PersonalRoundVerify"]?.Next).toBe("PersonalRoundOtherVerify");
    expect(items["PersonalRoundOtherVerify"]?.Next).toBe("PersonalRoundWaitsVerify");
    expect(items["PersonalRoundWaitsVerify"]?.Next).toBe("PersonalRoundLeaseVerify");
    expect(items["PersonalRoundLeaseVerify"]?.Next).toBe("Listed-VerifyPerson-codex");
    const branch = (id: string) => items[`Attempt-VerifyPerson-${id}`]?.Branches?.[0]?.States ?? {};
    for (const [id, model] of [
      ["codex", "codex-deep"],
      ["claude", "opus"],
    ] as const) {
      expect(JSON.stringify(branch(id)[`Review-VerifyPerson-${id}`]?.Parameters)).toContain(
        `{"Name":"LGTMOOSE_MODEL","Value":"${model}"}`,
      );
    }
    // Waits on the verifier's provider when it's limited, then ends with no output.
    expect(items["MarkLimited-VerifyPerson-codex"]?.Next).toBe("Stay-VerifyPerson-codex?");
    // (`moveOnWhenLimited`, which only `whenLimited: "shared"` sets, then a stay.)
    expect(items["Stay-VerifyPerson-codex?"]).toMatchObject({
      Choices: [{ Next: "BatchFailedVerify" }, { Next: "PersonalWaitVerify?" }],
      Default: "Listed-VerifyPerson-claude",
    });
    expect(items["PersonalWaitVerify?"]).toMatchObject({
      Choices: [
        { Next: "PersonalWaitCheckVerify" },
        { Next: "PersonalFailedVerify" },
        { Next: "PersonalFailedVerify" },
        { Next: "PersonalExhaustedVerify" },
      ],
      Default: "BatchFailedVerify",
    });
    expect(items.PersonalExhaustedVerify).toMatchObject({
      Type: "Task",
      End: true,
      Parameters: { action: "waited-on-author", "runId.$": "$.runId", "index.$": "$.index" },
    });
    expect(
      Object.keys(items).filter((id) =>
        /^Attempt(Verify)?-(?!VerifyPerson)|^AttemptVerify$/.test(id),
      ),
    ).toEqual([]);
  });

  it("tells each release what follows it in its own chain: the verifier's order, no shared one", () => {
    const release = (map: State | undefined, label: string, id: string) =>
      (
        map?.ItemProcessor?.States[`Attempt-${label}Person-${id}`]?.Branches?.[0]?.States[
          `Release-${label}Person-${id}`
        ]?.Parameters as { follow?: { later?: string[]; shared?: boolean } } | undefined
      )?.follow;
    // The verifier tries codex first; the reviewer, claude.
    expect(release(s.States.Verify, "Verify", "codex")).toMatchObject({
      later: ["claude"],
      shared: false,
    });
    expect(release(s.States.Verify, "Verify", "claude")).toMatchObject({
      later: [],
      shared: false,
    });
    expect(release(s.States.Batches, "", "claude")).toMatchObject({
      later: ["codex"],
      shared: false,
    });
    expect(release(s.States.Batches, "", "codex")).toMatchObject({ later: [], shared: false });
  });
});

describe("personal Claude tokens off (the default)", () => {
  it("adds nothing: no task definition, no broker, no person states, no Claude API", () => {
    const s = synth();
    const text = JSON.stringify(s.resources);
    expect(text).not.toContain("LGTMOOSE_CREDENTIAL_SOURCE");
    expect(text).not.toContain("LGTMOOSE_PERSONAL");
    expect(text).not.toContain(PERSON_SECRET_PREFIX);
    expect(text).not.toContain("Attempt-Person-claude-personal");
    expect(s.States.Batches?.ItemSelector).not.toHaveProperty("item.$");
    expect(s.States.Verify?.ItemSelector).not.toHaveProperty("item.$");
    expect(JSON.stringify(s.States.Verify)).not.toContain("Person");
    s.template.resourceCountIs("AWS::KMS::Key", 0);
    expect(JSON.stringify(Template.fromStack(s.proxy).toJSON())).not.toContain("api.anthropic.com");
    expect(JSON.stringify(Template.fromStack(s.stacks.network).toJSON())).not.toContain(".kms");
  });

  it("still records each attempt, and a record that can't be written never fails the batch", () => {
    const s = synth();
    const items = s.States.Batches?.ItemProcessor?.States ?? {};
    // The only provider is also the last: its outcome is recorded, then the batch is done.
    expect(items.Attempt?.Next).toBe("CheckOutcome");
    expect(items.CheckOutcome?.Parameters).toMatchObject({
      action: "outcome",
      providerId: "bedrock",
      position: 1,
      last: true,
    });
    expect(items.CheckOutcome?.Next).toBe("BatchDone");
    expect(items.CheckOutcome?.Catch?.[0]).toMatchObject({
      ErrorEquals: ["States.ALL"],
      Next: "OutcomeUnknown",
    });
    expect(items.OutcomeUnknown?.Type).toBe("Succeed");
    // An attempt that failed outright is recorded, and the record's own failure is caught.
    expect(items.Attempt?.Catch?.[0]?.Next).toBe("RecordFailed");
    expect(items.RecordFailed?.Catch?.[0]).toMatchObject({
      ErrorEquals: ["States.ALL"],
      Next: "BatchFailed",
    });
    expect(items.RecordFailed?.Next).toBe("BatchFailed");
  });
});
