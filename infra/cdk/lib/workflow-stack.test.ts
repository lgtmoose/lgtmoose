import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Match, Template } from "aws-cdk-lib/assertions";
import {
  BOOTSTRAP_REQUEST_PREFIX,
  FEEDBACK_REPORT_KEY,
  VERIFY_PLAN_KEY_PATTERN,
  SECRET_NAMES,
  STACK_OUTPUTS,
  parseDeployConfig,
} from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp, type LgtmooseStacks } from "./app.js";
import { DATABASE_CA_FILE } from "./workflow-stack.js";
import { PROXY_URL } from "./proxy-stack.js";
import { appWithoutBundling } from "./test-utils.js";

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;

let stacks: LgtmooseStacks;
let template: Template;
let resources: Resources;

beforeAll(() => {
  const config = parseDeployConfig({
    allowedOrgs: ["lgtmoose"],
    providers: [
      { id: "claude", harness: "claude-code", auth: "oauth-token" },
      { id: "bedrock", harness: "claude-code", auth: "bedrock" },
    ],
  });
  stacks = buildApp(config, appWithoutBundling());
  template = Template.fromStack(stacks.workflow);
  resources = template.toJSON().Resources as Resources;
}, 120_000);

/** The logical ID a `{ Fn::GetAtt: [id, "Arn"] }` points at. */
function getAttId(value: unknown): string {
  const att = (value as { "Fn::GetAtt"?: [string, string] })["Fn::GetAtt"];
  if (att === undefined) throw new Error(`not a GetAtt: ${JSON.stringify(value)}`);
  return att[0];
}

/** The control task definition, or the sandbox one whose LGTMOOSE_PROVIDER is `provider`. */
function taskDefinition(provider: string) {
  const entry = Object.entries(resources).find(([, r]) => {
    if (r.Type !== "AWS::ECS::TaskDefinition") return false;
    const [container] = r.Properties.ContainerDefinitions as {
      Name: string;
      Environment: { Name: string; Value: unknown }[];
    }[];
    if (provider === "control") return container?.Name === "control";
    return container?.Environment.some(
      (e) => e.Name === "LGTMOOSE_PROVIDER" && e.Value === provider,
    );
  });
  if (entry === undefined) throw new Error(`no task definition for ${provider}`);
  return entry[1].Properties;
}

/** Every statement in the IAM policies attached to a role. */
function statements(
  roleId: string,
): { Action: string | string[]; Resource: unknown; Condition?: unknown }[] {
  return Object.values(resources)
    .filter((r) => r.Type === "AWS::IAM::Policy")
    .filter((r) => (r.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === roleId))
    .flatMap(
      (r) =>
        (
          r.Properties.PolicyDocument as {
            Statement: { Action: string | string[]; Resource: unknown; Condition?: unknown }[];
          }
        ).Statement,
    );
}

const actions = (list: { Action: string | string[] }[]) =>
  list.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));

describe("WorkflowStack", () => {
  it("has one cluster, a control task and one sandbox task per provider", () => {
    template.resourceCountIs("AWS::ECS::Cluster", 1);
    template.resourceCountIs("AWS::ECS::TaskDefinition", 3);
    expect(stacks.workflow.sandboxTaskDefinitions.size).toBe(2);
  });

  it("runs every container as hardened ARM64 Fargate: read-only root, privileges only to drop them", () => {
    for (const name of ["control", "claude", "bedrock"]) {
      const def = taskDefinition(name);
      expect(def.RuntimePlatform).toEqual({
        CpuArchitecture: "ARM64",
        OperatingSystemFamily: "LINUX",
      });
      expect(def.RequiresCompatibilities).toEqual(["FARGATE"]);
      expect(def.NetworkMode).toBe("awsvpc");
      const [container] = def.ContainerDefinitions as Record<string, unknown>[];
      expect(container).toMatchObject({
        ReadonlyRootFilesystem: true,
        User: "0",
        LinuxParameters: {
          Capabilities: {
            Drop: [
              "AUDIT_WRITE",
              "CHOWN",
              "DAC_OVERRIDE",
              "FOWNER",
              "FSETID",
              "KILL",
              "MKNOD",
              "NET_BIND_SERVICE",
              "NET_RAW",
              "SETFCAP",
              "SYS_CHROOT",
            ],
          },
          InitProcessEnabled: false,
        },
        MountPoints: [
          { ContainerPath: "/work", SourceVolume: "work", ReadOnly: false },
          { ContainerPath: "/tmp", SourceVolume: "tmp", ReadOnly: false },
        ],
      });
      expect(container).toEqual(
        expect.objectContaining({
          LinuxParameters: expect.objectContaining({
            Capabilities: expect.not.objectContaining({ Add: expect.anything() }),
          }),
        }),
      );
    }
  });

  it("lets the control task read the GitHub App and database secrets and the bucket", () => {
    const role = getAttId(taskDefinition("control").TaskRoleArn);
    const granted = statements(role);
    expect(actions(granted)).toEqual(
      expect.arrayContaining(["secretsmanager:GetSecretValue", "s3:PutObject", "s3:GetObject*"]),
    );
    expect(JSON.stringify(granted)).toContain(SECRET_NAMES.githubApp);
  });

  it("doesn't import the database endpoint, so the database can be replaced", () => {
    const [container] = taskDefinition("control").ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    const names = Object.keys(env);
    expect(env.GITHUB_APP_SECRET_ARN).toBe(SECRET_NAMES.githubApp);
    const lambdaSecretIds = Object.values(resources)
      .filter((resource) => resource.Type === "AWS::Lambda::Function")
      .flatMap((resource) => {
        const variables =
          (resource.Properties.Environment as { Variables?: Record<string, unknown> })?.Variables ??
          {};
        return variables.GITHUB_APP_SECRET_ARN === undefined
          ? []
          : [variables.GITHUB_APP_SECRET_ARN];
      });
    expect(lambdaSecretIds.length).toBeGreaterThan(0);
    expect(lambdaSecretIds).toEqual(lambdaSecretIds.map(() => SECRET_NAMES.githubApp));
    expect(names).toContain("DATABASE_SECRET_ARN");
    expect(names).not.toContain("DATABASE_HOST");
    // A cross-stack import of it would be named after the GetAtt: ...EndpointAddress...
    expect(JSON.stringify(template.toJSON())).not.toMatch(/Endpoint\.?Address/);
  });

  it("gives sandbox task roles no secrets, no S3, and Bedrock only when used", () => {
    for (const provider of ["claude", "bedrock"]) {
      const role = getAttId(taskDefinition(provider).TaskRoleArn);
      const granted = statements(role);
      expect(actions(granted).filter((a) => a.startsWith("secretsmanager:"))).toEqual([]);
      // One role serves every run, so S3 access couldn't be scoped to a run: presigned URLs.
      expect(actions(granted).filter((a) => a.startsWith("s3:"))).toEqual([]);
      const bedrock = actions(granted).filter((a) => a.startsWith("bedrock:"));
      expect(bedrock.length > 0).toBe(provider === "bedrock");
    }
  });

  it("refuses a provider whose secret name ends like a random suffix", () => {
    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [{ id: "x-backup", harness: "claude-code", auth: "oauth-token" }],
    });
    expect(() => buildApp(config, appWithoutBundling())).toThrow(/lgtmoose\/provider\/x-backup/);
  }, 120_000);

  it("injects only the task's own provider credential, read by its execution role", () => {
    const claude = taskDefinition("claude");
    const [container] = claude.ContainerDefinitions as { Secrets?: { Name: string }[] }[];
    expect(container?.Secrets?.map((s) => s.Name)).toEqual(["LGTMOOSE_PROVIDER_CREDENTIAL"]);
    const execution = statements(getAttId(claude.ExecutionRoleArn));
    const secretResources = JSON.stringify(
      execution.filter((s) => actions([s]).includes("secretsmanager:GetSecretValue")),
    );
    expect(secretResources).toContain(SECRET_NAMES.provider("claude"));
    expect(secretResources).not.toContain(SECRET_NAMES.githubApp);

    const bedrock = taskDefinition("bedrock");
    const [bedrockContainer] = bedrock.ContainerDefinitions as { Secrets?: unknown }[];
    expect(bedrockContainer?.Secrets).toBeUndefined();
  });

  it("sends sandbox traffic through the proxy, except to the AWS endpoints", () => {
    const [container] = taskDefinition("claude").ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    expect(env.HTTPS_PROXY).toBe(PROXY_URL);
    expect(env.ARTIFACT_BUCKET).toBeUndefined();
    expect(JSON.stringify(env.NO_PROXY)).toContain("169.254.170.2");
    expect(JSON.stringify(env.NO_PROXY)).toContain("127.0.0.1");
    expect(JSON.stringify(env.NO_PROXY)).not.toContain("bedrock");
  });

  it("outputs what the workflow needs to start tasks", () => {
    const outputs = template.toJSON().Outputs as Record<string, unknown>;
    // The verify runner's outputs only with verify runs on (verify-runs.test.ts).
    const {
      verifyRunTaskDefinitionArns,
      verifyRunnerSecurityGroupId,
      verifySetupTaskDefinitionArns,
      verifySetupSecurityGroupId,
      ...workflow
    } = STACK_OUTPUTS.workflow;
    expect(Object.keys(outputs)).toEqual(expect.arrayContaining(Object.values(workflow)));
    expect(Object.keys(outputs)).not.toContain(verifyRunTaskDefinitionArns);
    expect(Object.keys(outputs)).not.toContain(verifyRunnerSecurityGroupId);
    expect(Object.keys(outputs)).not.toContain(verifySetupTaskDefinitionArns);
    expect(Object.keys(outputs)).not.toContain(verifySetupSecurityGroupId);
    template.hasOutput(STACK_OUTPUTS.workflow.sandboxTaskDefinitionArns, {
      Value: Match.objectLike({ "Fn::Join": Match.anyValue() }),
    });
    // A JSON object: provider id → task definition ARN, joined at deploy time.
    const arns = JSON.stringify(outputs[STACK_OUTPUTS.workflow.sandboxTaskDefinitionArns]);
    expect(arns).toContain('{\\"claude\\":\\"');
    expect(arns).toContain('\\"bedrock\\":\\"');
  });
});

interface State {
  Type: string;
  Resource?: string;
  Next?: string;
  End?: boolean;
  TimeoutSeconds?: number;
  ResultPath?: string | null;
  MaxConcurrency?: number;
  ItemsPath?: string;
  ItemSelector?: Record<string, unknown>;
  Seconds?: number;
  SecondsPath?: string;
  HeartbeatSeconds?: number;
  Parameters?: Record<string, unknown>;
  Retry?: { ErrorEquals: string[]; MaxAttempts?: number; BackoffRate?: number }[];
  Catch?: { ErrorEquals: string[]; Next: string }[];
  ItemProcessor?: { StartAt: string; States: Record<string, State> };
  Branches?: { StartAt: string; States: Record<string, State> }[];
  Choices?: {
    Variable?: string;
    And?: { Variable: string; NumericGreaterThan?: number }[];
    BooleanEquals?: boolean;
    NumericGreaterThan?: number;
    Next: string;
  }[];
  Default?: string;
}

/** The state machine's definition, with deploy-time references replaced by "REF". */
function definition(): { StartAt: string; States: Record<string, State>; TimeoutSeconds: number } {
  const [machine] = Object.values(resources).filter(
    (r) => r.Type === "AWS::StepFunctions::StateMachine",
  );
  const body = machine?.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] };
  const text = body["Fn::Join"][1]
    .map((part) => (typeof part === "string" ? part : "REF"))
    .join("");
  return JSON.parse(text) as ReturnType<typeof definition>;
}

/** The states of one batch attempt: the Parallel branch inside the map. */
function batchStates(): Record<string, State> {
  return definition().States.Batches?.ItemProcessor?.States.Attempt?.Branches?.[0]?.States ?? {};
}

function overrides(state: State | undefined): Record<string, unknown> {
  const containers =
    (
      state?.Parameters?.Overrides as
        | {
            ContainerOverrides: {
              Environment: { Name: string; Value?: string; "Value.$"?: string }[];
            }[];
          }
        | undefined
    )?.ContainerOverrides ?? [];
  return Object.fromEntries(
    (containers[0]?.Environment ?? []).map((e) => [e.Name, e.Value ?? `$:${e["Value.$"]}`]),
  );
}

describe("review state machine", () => {
  it("debounces, prepares, maps the batches, then posts", () => {
    const { StartAt, States } = definition();
    expect(StartAt).toBe("Debounce");
    expect(States.Debounce).toMatchObject({
      Type: "Wait",
      SecondsPath: "$.debounceSeconds",
      Next: "Prepare",
    });
    expect(States.Prepare?.Resource).toContain("ecs:runTask.waitForTaskToken");
    expect(States.Prepare?.Next).toBe("Superseded?");
    expect(States["Superseded?"]).toMatchObject({
      Choices: [{ Variable: "$.prepared.superseded", BooleanEquals: true, Next: "Superseded" }],
      Default: "Batches",
    });
    expect(States.Batches).toMatchObject({ Type: "Map", ItemsPath: "$.prepared.batches" });
    expect(States.Batches?.Next).toBe("PlanVerification");
    expect(States.PlanVerification?.Next).toBe("Verify?");
    expect(States["Verify?"]).toMatchObject({
      Choices: [{ Variable: "$.verification.run", BooleanEquals: true, Next: "Verify" }],
      Default: "Post",
    });
    expect(States.Verify).toMatchObject({ Type: "Map", ItemsPath: "$.verification.batches" });
    expect(States.Verify?.Next).toBe("Post");
    expect(States.Post).toMatchObject({ End: true });
    // A stop mustn't cut a post short: post reports on a task token instead of `.sync`.
    expect(States.Post?.Resource).toContain("ecs:runTask.waitForTaskToken");
    // A control task that dies before reporting fails the step in minutes, not half an hour,
    // with room for a cold Fargate start before the first heartbeat.
    expect(States.Post?.HeartbeatSeconds).toBe(300);
    // Post resumes from its recorded progress, so a failed write or a dead task is retried,
    // without jitter, for longer in all than the heartbeat timeout.
    const retry = States.Post?.Retry?.[1] as
      | {
          IntervalSeconds?: number;
          MaxAttempts?: number;
          BackoffRate?: number;
          JitterStrategy?: string;
        }
      | undefined;
    expect(retry?.JitterStrategy ?? "NONE").toBe("NONE");
    const waits = Array.from(
      { length: retry?.MaxAttempts ?? 0 },
      (_, i) => (retry?.IntervalSeconds ?? 0) * (retry?.BackoffRate ?? 1) ** i,
    );
    expect(waits.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThan(
      States.Post?.HeartbeatSeconds ?? Infinity,
    );
    expect(States.Post?.Retry?.map((retry) => retry.ErrorEquals)).toEqual([
      ["ECS.AmazonECSException", "ECS.ServerException"],
      ["Lgtmoose.PostFailed", "States.HeartbeatTimeout"],
    ]);
    expect(States.Prepare?.HeartbeatSeconds).toBe(300);
    expect(overrides(States.Post).LGTMOOSE_TASK_TOKEN).toBe("$:$$.Task.Token");

    const items = States.Batches?.ItemProcessor;
    // Batch 0 starts at once. The rest wait so they can read its prompt cache, as long as
    // prepare's output says (`batchStaggerSeconds` with its runtime override, NIC-1470).
    expect(items?.StartAt).toBe("Stagger?");
    expect(items?.States["Stagger?"]).toMatchObject({
      Type: "Choice",
      Choices: [
        {
          And: [
            { Variable: "$.index", NumericGreaterThan: 0 },
            { Variable: "$.stagger", NumericGreaterThan: 0 },
          ],
          Next: "Stagger",
        },
      ],
      Default: "Attempt",
    });
    expect(items?.States.Stagger).toMatchObject({
      Type: "Wait",
      SecondsPath: "$.stagger",
      Next: "Attempt",
    });
    expect(States.Batches?.ItemSelector).toMatchObject({
      "stagger.$": "$.prepared.staggerSeconds",
    });
    // The deploy file's stagger goes to the control task, which puts the override on top.
    const [container] = taskDefinition("control").ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    expect(env.LGTMOOSE_BATCH_STAGGER_SECONDS).toBe("30");
    // Each attempt presigns afresh: Presign and Review run inside one retried Parallel.
    expect(items?.States.Attempt?.Type).toBe("Parallel");
    const attempt = batchStates();
    expect(attempt.Presign?.Next).toBe("Review");
    expect(attempt.Review?.Resource).toContain("ecs:runTask.sync");
  });

  it("caps the map at the configured concurrency, or the reviewer credential's if lower", () => {
    // maxConcurrency is 4 by default; the reviewer's Claude plan token allows 2 at once.
    expect(definition().States.Batches?.MaxConcurrency).toBe(2);
    const bedrockFirst = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      maxConcurrency: 6,
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    });
    const machine = Object.values(
      Template.fromStack(buildApp(bedrockFirst, appWithoutBundling()).workflow).toJSON()
        .Resources as Resources,
    ).find((r) => r.Type === "AWS::StepFunctions::StateMachine");
    const body = machine?.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] };
    const text = body["Fn::Join"][1].map((p) => (typeof p === "string" ? p : "REF")).join("");
    // Bedrock has no stored credential to limit it.
    const parsed = JSON.parse(text) as ReturnType<typeof definition>;
    expect(parsed.States.Batches?.MaxConcurrency).toBe(6);
  }, 120_000);

  it("falls back to the next provider when a batch hits a limit, and fails it after the last", () => {
    const items = definition().States.Batches?.ItemProcessor?.States ?? {};
    // The reviewer's attempt, then a look at its output.
    expect(items.Attempt?.Next).toBe("CheckOutcome");
    expect(items.CheckOutcome?.Parameters).toMatchObject({
      action: "outcome",
      "runId.$": "$.runId",
      "index.$": "$.index",
      providerId: "claude",
      // Recorded as the chain's first provider (NIC-1230).
      position: 1,
    });
    expect(items["FallBack?"]).toMatchObject({
      Choices: [{ Variable: "$.outcome.fallback", BooleanEquals: true, Next: "Attempt-bedrock" }],
      Default: "BatchDone",
    });
    // An attempt that failed outright is recorded, then moves on too, recorded or not.
    expect(items.Attempt?.Catch?.[0]?.Next).toBe("RecordFailed");
    expect(items.RecordFailed?.Parameters).toMatchObject({ failed: true, position: 1 });
    expect(items.RecordFailed?.Next).toBe("Attempt-bedrock");
    expect(items.RecordFailed?.Catch?.[0]?.Next).toBe("Attempt-bedrock");
    // The last provider's outcome stands: it's only recorded, and a failure there fails the batch.
    expect(items["Attempt-bedrock"]?.Next).toBe("CheckOutcome-bedrock");
    expect(items["CheckOutcome-bedrock"]?.Parameters).toMatchObject({
      providerId: "bedrock",
      position: 2,
      last: true,
    });
    expect(items["CheckOutcome-bedrock"]?.Next).toBe("BatchDone-bedrock");
    expect(items["Attempt-bedrock"]?.Catch?.[0]?.Next).toBe("RecordFailed-bedrock");
    expect(items["RecordFailed-bedrock"]?.Next).toBe("BatchFailed");
    // Each provider's attempt runs its own sandbox task.
    const branch = items["Attempt-bedrock"]?.Branches?.[0]?.States ?? {};
    expect(branch["Review-bedrock"]?.Parameters?.TaskDefinition).toBe(
      taskDefinition("bedrock").Family,
    );
    // Bedrock has no stored credential: nothing to lease.
    expect(branch["Lease-bedrock"]).toBeUndefined();
  });

  it("gives each sandbox task its own provider's model", () => {
    const model = (provider: string) =>
      (
        (
          taskDefinition(provider).ContainerDefinitions as {
            Environment: { Name: string; Value: unknown }[];
          }[]
        )[0]?.Environment ?? []
      ).find((e) => e.Name === "LGTMOOSE_MODEL")?.Value;
    expect(model("claude")).toBe("sonnet");
    expect(model("bedrock")).toBe("sonnet");
  });

  it("sets a thinking cap only when the provider configures one", () => {
    const names = (provider: string) =>
      (
        (
          taskDefinition(provider).ContainerDefinitions as {
            Environment: { Name: string }[];
          }[]
        )[0]?.Environment ?? []
      ).map((e) => e.Name);
    expect(names("claude")).not.toContain("LGTMOOSE_THINKING_TOKENS");
    expect(names("bedrock")).not.toContain("LGTMOOSE_FAST_THINKING_TOKENS");

    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        {
          id: "claude",
          harness: "claude-code",
          auth: "oauth-token",
          thinkingTokens: { standard: 2000, fast: 1024 },
        },
      ],
    });
    const built = Template.fromStack(buildApp(config, appWithoutBundling()).workflow);
    const envs = Object.values(built.findResources("AWS::ECS::TaskDefinition")).flatMap(
      (def) =>
        (
          def.Properties.ContainerDefinitions as {
            Environment?: { Name: string; Value: unknown }[];
          }[]
        )[0]?.Environment ?? [],
    );
    expect(envs).toContainEqual({ Name: "LGTMOOSE_THINKING_TOKENS", Value: "2000" });
    expect(envs).toContainEqual({ Name: "LGTMOOSE_FAST_THINKING_TOKENS", Value: "1024" });
  }, 120_000);

  it("sets each tier's effort on the shared and the personal sandbox, only where configured", () => {
    const effortNames = (provider: string) =>
      (
        (
          taskDefinition(provider).ContainerDefinitions as {
            Environment: { Name: string }[];
          }[]
        )[0]?.Environment ?? []
      )
        .map((e) => e.Name)
        .filter((name) => name.endsWith("_EFFORT"));
    expect(effortNames("claude")).toEqual([]);
    expect(effortNames("bedrock")).toEqual([]);

    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        { id: "shared", harness: "claude-code", auth: "oauth-token", effort: { standard: "max" } },
        {
          id: "mine",
          harness: "claude-code",
          credentials: "personal",
          auth: "oauth-token",
          effort: { fast: "medium", deep: "high" },
        },
      ],
    });
    const built = Template.fromStack(buildApp(config, appWithoutBundling()).workflow);
    const envOf = (provider: string) => {
      const def = Object.values(built.findResources("AWS::ECS::TaskDefinition")).find((d) =>
        JSON.stringify(d.Properties.ContainerDefinitions).includes(
          `{"Name":"LGTMOOSE_PROVIDER","Value":"${provider}"}`,
        ),
      );
      if (def === undefined) throw new Error(`no task definition for ${provider}`);
      const [container] = def.Properties.ContainerDefinitions as {
        Environment: { Name: string; Value: unknown }[];
      }[];
      return Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    };
    const efforts = (env: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(env).filter(([name]) => name.endsWith("_EFFORT")));
    expect(efforts(envOf("shared"))).toEqual({ LGTMOOSE_EFFORT: "max" });
    expect(envOf("mine")).toMatchObject({ LGTMOOSE_CREDENTIAL_SOURCE: "handoff" });
    expect(efforts(envOf("mine"))).toEqual({
      LGTMOOSE_FAST_EFFORT: "medium",
      LGTMOOSE_DEEP_EFFORT: "high",
    });
  }, 120_000);

  it("passes each step its command and the execution, and the job to prepare", () => {
    const { States } = definition();
    expect(overrides(States.Prepare)).toEqual({
      LGTMOOSE_EXECUTION_ARN: "$:$$.Execution.Id",
      LGTMOOSE_COMMAND: "prepare",
      LGTMOOSE_JOB: "$:States.JsonToString($$.Execution.Input)",
      LGTMOOSE_TASK_TOKEN: "$:$$.Task.Token",
    });
    expect(overrides(States.Post)).toMatchObject({
      LGTMOOSE_COMMAND: "post",
      LGTMOOSE_RUN_ID: "$:$.prepared.runId",
      // How many attempts the step has (its retries and the first try), and its retry count.
      LGTMOOSE_POST_RETRY: "$:States.Format('{}', $$.State.RetryCount)",
      LGTMOOSE_POST_ATTEMPTS: "4",
    });
    expect(overrides(States.MarkFailed)).toMatchObject({
      LGTMOOSE_COMMAND: "fail",
      LGTMOOSE_ERROR: "$:$.error.Error",
    });
    expect(overrides(batchStates().Review)).toEqual({
      LGTMOOSE_BATCH_URLS: "$:$.presigned.urls",
      LGTMOOSE_REQUEST_FIGURES: "1",
    });
  });

  it("starts sandbox tasks in the sandbox subnets, with the reviewer's task and no public IP", () => {
    const review = batchStates().Review;
    const network = (
      review?.Parameters?.NetworkConfiguration as
        | {
            AwsvpcConfiguration: {
              AssignPublicIp?: string;
              Subnets: unknown[];
              SecurityGroups: unknown[];
            };
          }
        | undefined
    )?.AwsvpcConfiguration ?? { AssignPublicIp: undefined, Subnets: [], SecurityGroups: [] };
    // CDK leaves AssignPublicIp out for `assignPublicIp: false`; RunTask defaults it to DISABLED.
    expect(network.AssignPublicIp ?? "DISABLED").toBe("DISABLED");
    expect(network.Subnets.length).toBeGreaterThan(0);
    // Every task the machine starts: no public addresses anywhere. The verifier's sandbox is
    // the second map (NIC-1239); plan verification is the extra control task.
    const verifyStates =
      definition().States.Verify?.ItemProcessor?.States.AttemptVerify?.Branches?.[0]?.States ?? {};
    const all = [
      ...Object.values(definition().States),
      ...Object.values(batchStates()),
      ...Object.values(verifyStates),
    ].filter((s) => s.Resource?.includes("ecs:runTask"));
    expect(all).toHaveLength(6);
    // The verifier's task runs the provider's deep-tier model.
    expect(overrides(verifyStates.ReviewVerify).LGTMOOSE_MODEL).toBe("opus");
    for (const state of all) {
      expect(JSON.stringify(state.Parameters?.NetworkConfiguration)).not.toContain("ENABLED");
    }
    // The first provider reviews by default: its family, not the Bedrock one.
    expect(review?.Parameters?.TaskDefinition).toBe(taskDefinition("claude").Family);
    expect(taskDefinition("claude").Family).not.toBe(taskDefinition("bedrock").Family);
  });

  it("times out and retries with backoff; post retries only tasks that never started", () => {
    const { States, TimeoutSeconds } = definition();
    // No execution timeout: it would skip the fail step. Each task bounds its own time.
    expect(TimeoutSeconds).toBeUndefined();
    const review = batchStates().Review;
    const attempt = States.Batches?.ItemProcessor?.States.Attempt;
    for (const state of [States.Prepare, States.Post, review, States.MarkFailed]) {
      expect(state?.TimeoutSeconds).toBeGreaterThan(0);
    }
    for (const state of [States.Prepare, States.Post, States.MarkFailed]) {
      expect(state?.Retry?.[0]?.BackoffRate).toBe(2);
    }
    // An attempt isn't retried for a busy or unusable credential (the lease waits on its own),
    // and is retried with backoff for anything else.
    expect(attempt?.Retry?.[0]).toMatchObject({
      ErrorEquals: ["Lgtmoose.CredentialBusy", "Lgtmoose.CredentialUnavailable"],
      MaxAttempts: 0,
    });
    expect(attempt?.Retry?.[1]).toMatchObject({ ErrorEquals: ["States.ALL"], BackoffRate: 2 });
    // The model's 20 minutes, the harness's 5 of setup and 10 of overhead.
    expect(review?.TimeoutSeconds).toBe(35 * 60);
    // The attempt retries as a whole, so the sandbox task itself doesn't.
    expect(review?.Retry).toBeUndefined();
    expect(States.Post?.Retry?.flatMap((r) => r.ErrorEquals)).not.toContain("States.ALL");
    expect(States.Post?.Retry?.flatMap((r) => r.ErrorEquals)).not.toContain("States.TaskFailed");
  });

  it("marks the run failed and posts nothing when a step fails", () => {
    const { States } = definition();
    for (const name of ["Prepare", "Batches", "PlanVerification", "Verify", "Post"]) {
      expect(States[name]?.Catch).toEqual([
        expect.objectContaining({ ErrorEquals: ["States.ALL"], Next: "MarkFailed" }),
      ]);
    }
    expect(States.MarkFailed?.Next).toBe("ReviewFailed");
    expect(States.ReviewFailed?.Type).toBe("Fail");
    // A batch that fails for good, on every provider, leaves no output; the review is
    // incomplete, not failed.
    const items = States.Batches?.ItemProcessor?.States ?? {};
    expect(items["Attempt-bedrock"]?.Catch?.[0]?.Next).toBe("RecordFailed-bedrock");
    expect(items["RecordFailed-bedrock"]?.Next).toBe("BatchFailed");
    expect(items["RecordFailed-bedrock"]?.Catch?.[0]?.Next).toBe("BatchFailed");
    expect(items.BatchFailed?.Type).toBe("Pass");
  });

  it("logs without execution data, which holds task tokens and presigned URLs", () => {
    template.hasResourceProperties("AWS::StepFunctions::StateMachine", {
      LoggingConfiguration: Match.objectLike({ IncludeExecutionData: false }),
    });
  });

  it("scopes PassRole to the workflow's own task roles", () => {
    const machine = Object.values(resources).find(
      (r) => r.Type === "AWS::StepFunctions::StateMachine",
    );
    const role = getAttId(machine?.Properties.RoleArn);
    const passRole = statements(role).filter((s) => actions([s]).includes("iam:PassRole"));
    expect(passRole.length).toBeGreaterThan(0);
    for (const statement of passRole) {
      expect(JSON.stringify(statement.Resource)).not.toContain('"*"');
      expect(JSON.stringify(statement.Resource)).toContain("TaskRole");
    }
  });

  it("signs URLs with a presigner role that reaches only run objects, for a fixed hour", () => {
    const fn = Object.entries(resources).find(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Environment).includes("LGTMOOSE_URL_TTL_SECONDS"),
    );
    const env =
      (fn?.[1].Properties.Environment as { Variables?: Record<string, unknown> } | undefined)
        ?.Variables ?? {};
    // One attempt (35 minutes) plus room to start, inside the one-hour session.
    expect(env.LGTMOOSE_URL_TTL_SECONDS).toBe("3000");
    expect(env.LGTMOOSE_PRESIGNER_SESSION_SECONDS).toBe("3600");
    const presignerId = getAttId(env.LGTMOOSE_PRESIGNER_ROLE_ARN);
    expect(resources[presignerId]?.Properties.MaxSessionDuration).toBe(3600);
    // The function itself can only assume the presigner role; it reaches no S3 on its own.
    const own = statements(getAttId(fn?.[1].Properties.Role));
    expect(actions(own).filter((a) => a.startsWith("s3:"))).toEqual([]);
    expect(actions(own)).toContain("sts:AssumeRole");
    const granted = statements(presignerId);
    const s3 = granted.filter((s) => actions([s]).some((a) => a.startsWith("s3:")));
    expect(s3.length).toBeGreaterThan(0);
    for (const statement of s3) {
      if (actions([statement]).includes("s3:ListBucket")) {
        // Listing the bucket, unconditioned (NIC-1230): a missing output is NoSuchKey.
        expect(actions([statement])).toEqual(["s3:ListBucket"]);
        expect(statement.Condition).toBeUndefined();
        continue;
      }
      for (const resource of [statement.Resource].flat()) {
        expect(JSON.stringify(resource)).toContain("/runs/*");
      }
    }
    const control = statements(getAttId(taskDefinition("control").TaskRoleArn));
    expect(actions(control)).toEqual(
      expect.arrayContaining([
        "states:SendTaskSuccess",
        "states:SendTaskFailure",
        "states:DescribeExecution",
        "ecs:DescribeTasks",
      ]),
    );
  });

  it("gives the control task the reviewer's model and shadow mode", () => {
    const [container] = taskDefinition("control").ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    expect(env).toMatchObject({
      LGTMOOSE_REVIEWER_MODEL: "sonnet",
      LGTMOOSE_SHADOW: "true",
      LGTMOOSE_BATCH_TIMEOUT_MS: String(20 * 60_000),
      LGTMOOSE_DATABASE_CA_FILE: DATABASE_CA_FILE,
    });
    expect(env).not.toHaveProperty("NODE_EXTRA_CA_CERTS");
  });

  it("installs the database CA at the path the task reads, and checks the bundle", () => {
    const dockerfile = readFileSync(
      join(fileURLToPath(new URL(".", import.meta.url)), "../../../apps/control/Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(DATABASE_CA_FILE);
    expect(dockerfile).toContain("sha256sum -c");
    expect(dockerfile).toContain("BEGIN CERTIFICATE");
    expect(dockerfile).not.toContain("NODE_EXTRA_CA_CERTS");
    expect(dockerfile).toMatch(/[a-f0-9]{64} {2}\/etc\/ssl\/rds-global-bundle\.pem/);
  });

  it("opens the mounted volumes as root, then runs as uid 10001 with no capabilities", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const entrypoint = readFileSync(join(root, "../../../infra/task-entrypoint.sh"), "utf8");
    expect(entrypoint).toContain("chmod 1777 /tmp /work");
    expect(entrypoint).toMatch(
      /exec \/usr\/bin\/setpriv --reuid=10001 --regid=10001 --clear-groups \\\s+--inh-caps=-all --bounding-set=-all --no-new-privs \\\s+-- \/usr\/bin\/tini -g -- \/usr\/local\/bin\/node \/app\/dist\/index\.js "\$@"/,
    );
    expect(entrypoint).toMatch(
      /exec \/usr\/bin\/tini -g -- \/usr\/local\/bin\/node \/app\/dist\/index\.js "\$@"/,
    );
    for (const file of ["../../../apps/control/Dockerfile", "../../../infra/sandbox/Dockerfile"]) {
      const dockerfile = readFileSync(join(root, file), "utf8");
      expect(dockerfile).toContain("test -x /usr/bin/tini");
      expect(dockerfile).toContain("test -x /usr/bin/setpriv");
      expect(dockerfile).toContain("--home-dir /tmp");
      expect(dockerfile).toContain("USER lgtmoose");
      expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/lgtmoose-entrypoint"]');
    }
  });

  it("passes the providers' tuning to the control task, for the batch inputs (NIC-1469)", () => {
    const [container] = taskDefinition("control").ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    const providers = JSON.parse(String(env.LGTMOOSE_RUNTIME_PROVIDERS)) as Record<string, unknown>;
    expect(Object.keys(providers).sort()).toEqual(["bedrock", "claude"]);
    // Its scope, for the access rule (NIC-1470), and what the runtime settings tune.
    expect(providers.claude).toMatchObject({ harness: "claude-code", credentials: "shared" });
    // Never a credential.
    expect(String(env.LGTMOOSE_RUNTIME_PROVIDERS)).not.toMatch(/secret|arn:/i);
    // The reconciler prices the runs it settles by the same models (NIC-2449).
    const [reconcile] = Object.entries(resources).flatMap(([id, resource]) =>
      id.startsWith("ReconcileFunction") && resource.Type === "AWS::Lambda::Function"
        ? [resource.Properties as { Environment: { Variables: Record<string, unknown> } }]
        : [],
    );
    expect(JSON.parse(String(reconcile?.Environment.Variables.LGTMOOSE_RUNTIME_PROVIDERS))).toEqual(
      providers,
    );
  });

  it("passes the spend caps to the control task, and alarms only with a monthly cap", () => {
    const [container] = taskDefinition("control").ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    expect(JSON.parse(String(env.LGTMOOSE_BUDGETS))).toEqual({
      perPullRequest: {},
      verifyPerRepoMonthlyUsd: 20,
      prices: {},
    });
    expect(Object.keys(resources).filter((id) => id.startsWith("BudgetAlarm"))).toEqual([]);

    const capped = buildApp(
      parseDeployConfig({
        allowedOrgs: ["lgtmoose"],
        providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
        budgets: { monthlyUsd: 200 },
      }),
      appWithoutBundling(),
    );
    const alarms = Template.fromStack(capped.workflow).findResources("AWS::CloudWatch::Alarm", {
      Properties: { MetricName: "BudgetUsed", Namespace: "LGTMoose" },
    });
    expect(
      Object.values(alarms)
        .map((alarm) => (alarm.Properties as { Threshold: number }).Threshold)
        .sort((a, b) => a - b),
    ).toEqual([50, 80, 100]);
  }, 120_000);
});

describe("the spend rise alarm (NIC-2606)", () => {
  it("watches the reconciler's metric with no monthly cap, and keeps its state between runs", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "LGTMoose",
      MetricName: "DailySpendRise",
      Dimensions: Match.absent(),
      Statistic: "Maximum",
      Threshold: 100,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 1,
      TreatMissingData: "ignore",
    });
  });
});

describe("the reconciler alarm (NIC-2488)", () => {
  it.each([
    [5, 60],
    [30, 90],
    [1440, 2880],
  ])(
    "at a %i-minute interval, needs 3 intervals with no clean run, after %i minutes' warm-up",
    (interval, warmUp) => {
      const app = buildApp(
        parseDeployConfig({
          allowedOrgs: ["lgtmoose"],
          providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
          reconcileIntervalMinutes: interval,
        }),
        appWithoutBundling(),
      );
      const alarms = Object.entries(
        Template.fromStack(app.workflow).findResources("AWS::CloudWatch::Alarm"),
      ).filter(([id]) => id.startsWith("ReconcilerFailingAlarm"));
      expect(alarms).toHaveLength(1);
      const properties = alarms[0]?.[1].Properties as Record<string, unknown>;
      expect(properties).toMatchObject({
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        EvaluationPeriods: 3,
        TreatMissingData: "breaching",
        WarmUpConfiguration: {
          OnlyStartEvaluatingAfterWarmUpPeriodEnds: true,
          WarmUpPeriodDurationInMinutes: warmUp,
        },
      });
      // One metric: the alarm is billed for each it reads.
      const metrics = properties.Metrics as { Expression?: string; MetricStat?: unknown }[];
      expect(metrics.flatMap((metric) => metric.Expression ?? [])).toEqual(["FILL(errors, 1)"]);
      expect(metrics.flatMap((metric) => metric.MetricStat ?? [])).toEqual([
        {
          Metric: {
            Namespace: "LGTMoose",
            MetricName: "ReconcileErrors",
            Dimensions: [{ Name: "Component", Value: "reconciler" }],
          },
          Period: interval * 60,
          Stat: "Minimum",
        },
      ]);
      // CloudWatch's longest window is 7 days, or a day for a period under an hour.
      expect(3 * interval * 60).toBeLessThanOrEqual(interval < 60 ? 86_400 : 604_800);
    },
    120_000,
  );
});

describe("dispatcher", () => {
  function dispatcher() {
    const entry = Object.entries(resources).find(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Environment).includes("STATE_MACHINE_ARN"),
    );
    if (entry === undefined) throw new Error("no dispatcher function");
    return entry;
  }

  it("consumes the job queue one job at a time, with partial failures", () => {
    const [id] = dispatcher();
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionName: { Ref: id },
      // One: a job held behind a failing one mustn't use up its receives (NIC-2545).
      BatchSize: 1,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      ScalingConfig: { MaximumConcurrency: 5 },
    });
  });

  it("runs in the VPC with the control security group, inside the queue's visibility", () => {
    const [, fn] = dispatcher();
    expect(fn.Properties.VpcConfig).toBeDefined();
    expect(fn.Properties.Timeout).toBeLessThanOrEqual(50);
  });

  it("may start, list and stop review executions and read only the database secret", () => {
    const [, fn] = dispatcher();
    const granted = statements(getAttId(fn.Properties.Role));
    expect(actions(granted)).toEqual(
      expect.arrayContaining([
        "states:StartExecution",
        "states:StopExecution",
        "states:DescribeExecution",
        "secretsmanager:GetSecretValue",
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:SendMessage",
      ]),
    );
    // It sends to the dead-letter queue and the conversation queue, never to the job queue it
    // consumes.
    const sends = granted.filter((s) => actions([s]).includes("sqs:SendMessage"));
    expect(sends.map((s) => JSON.stringify(s.Resource)).sort()).toEqual([
      expect.stringContaining("ConversationQueue"),
      expect.stringContaining("JobDeadLetterQueue"),
    ]);
    expect(JSON.stringify(sends)).not.toContain('"JobQueue');
    const secrets = granted.filter((s) => actions([s]).includes("secretsmanager:GetSecretValue"));
    expect(secrets).toHaveLength(1);
    expect(actions(granted).some((a) => a.startsWith("s3:"))).toBe(false);
    const stop = granted.find((s) => actions([s]).includes("states:StopExecution"));
    expect(JSON.stringify(stop?.Resource)).toContain(":execution:");
    // It finds a PR's executions in the database, never by listing the state machine's.
    expect(actions(granted)).not.toContain("states:ListExecutions");
  });
});

describe("conversation", () => {
  function conversation() {
    const entry = Object.entries(resources).find(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Description ?? "").includes("@lgtmoose commands"),
    );
    if (entry === undefined) throw new Error("no conversation function");
    return entry;
  }

  it("has a FIFO queue with a dead-letter queue and an alarm on it", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      FifoQueue: true,
      ContentBasedDeduplication: false,
      RedrivePolicy: { maxReceiveCount: 5 },
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmDescription: Match.stringLikeRegexp("comment jobs failed"),
    });
  });

  it("consumes the conversation queue with partial failures, in the VPC, with shadow mode", () => {
    const [id, fn] = conversation();
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionName: { Ref: id },
      // One: a job held behind a failing one mustn't use up its receives (NIC-2543).
      BatchSize: 1,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      ScalingConfig: { MaximumConcurrency: 2 },
    });
    expect(fn.Properties.VpcConfig).toBeDefined();
    const env = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env).toMatchObject({ LGTMOOSE_SHADOW: "true" });
  });

  it("may send to the job queue, read the database and App secrets and the heads' plans, and nothing else", () => {
    const [, fn] = conversation();
    const granted = statements(getAttId(fn.Properties.Role));
    const sends = granted.filter((s) => actions([s]).includes("sqs:SendMessage"));
    expect(sends.map((s) => JSON.stringify(s.Resource))).toEqual([
      expect.stringContaining("JobQueue"),
    ]);
    const secrets = granted.filter((s) => actions([s]).includes("secretsmanager:GetSecretValue"));
    expect(secrets).toHaveLength(2);
    expect(actions(granted).some((a) => a.startsWith("states:"))).toBe(false);
    // In the artifact bucket, it reads the heads' verification plans (NIC-1284) and nothing else.
    const s3 = granted.filter((s) => actions([s]).some((a) => a.startsWith("s3:")));
    expect(s3).toHaveLength(2);
    // A listing under `runs/heads/` only, to tell a missing plan from an unreadable one.
    const list = s3.find((statement) => actions([statement]).includes("s3:ListBucket"));
    const get = s3.find((statement) => statement !== list);
    if (list === undefined || get === undefined) throw new Error("no listing or no read");
    expect(actions([list])).toEqual(["s3:ListBucket"]);
    expect(list.Condition).toEqual({ StringLike: { "s3:prefix": ["runs/heads/*"] } });
    // GetObject on the plans and nothing else.
    expect(actions([get])).toEqual(["s3:GetObject"]);
    const objects = JSON.stringify(get.Resource);
    expect(objects).toContain(`/${VERIFY_PLAN_KEY_PATTERN}`);
    expect(objects.replaceAll(`/${VERIFY_PLAN_KEY_PATTERN}`, "")).not.toMatch(/\/\*"|\/runs\//);
    const env = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env).toHaveProperty("ARTIFACT_BUCKET");
    expect(actions(granted).some((a) => a.startsWith("bedrock:"))).toBe(false);
    // No wildcard action anywhere (no `s3:List*`), and nothing on named-check overrides, which
    // are in the database (NIC-1241); nor any KMS grant to write with: the bucket is S3-managed.
    expect(actions(granted).filter((a) => a.includes("*"))).toEqual([]);
    expect(JSON.stringify(s3)).not.toContain("runs/checks");
    expect(
      actions(granted).filter(
        (a) => a.startsWith("kms:Encrypt") || a.startsWith("kms:GenerateDataKey"),
      ),
    ).toEqual([]);
  });
});

describe("learnings sync", () => {
  function syncFunction() {
    const entry = Object.entries(resources).find(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Description ?? "").includes("learnings sync PR"),
    );
    if (entry === undefined) throw new Error("no learnings sync function");
    return entry;
  }

  it("runs daily on its own function, apart from the reconciler", () => {
    const [id, fn] = syncFunction();
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "cron(17 6 * * ? *)",
      Target: { Arn: { "Fn::GetAtt": [id, "Arn"] } },
    });
    expect(fn.Properties.VpcConfig).toBeDefined();
    expect(fn.Properties.ReservedConcurrentExecutions).toBe(1);
    expect(fn.Properties.Timeout).toBe(900);
    const env = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env).toMatchObject({ ALLOWED_ORGS: "lgtmoose", LGTMOOSE_SHADOW: "true" });
    // No queue, bucket or workflow: only the database and GitHub.
    expect(env.JOB_QUEUE_URL).toBeUndefined();
    expect(env.ARTIFACT_BUCKET).toBeUndefined();
  });
});

describe("reconciler", () => {
  function reconciler() {
    const entry = Object.entries(resources).find(
      ([, r]) =>
        r.Type === "AWS::Lambda::Function" &&
        JSON.stringify(r.Properties.Environment).includes("RECONCILE_LOOKBACK_HOURS"),
    );
    if (entry === undefined) throw new Error("no reconciler function");
    return entry;
  }

  it("runs every 30 minutes by default, without retries", () => {
    const [id] = reconciler();
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "rate(30 minutes)",
      State: "ENABLED",
      Target: {
        Arn: { "Fn::GetAtt": [id, "Arn"] },
        RetryPolicy: { MaximumRetryAttempts: 0 },
      },
    });
  });

  it("runs one at a time in the VPC, with the allowed orgs, shadow mode and its interval", () => {
    const [, fn] = reconciler();
    expect(fn.Properties.VpcConfig).toBeDefined();
    expect(fn.Properties.ReservedConcurrentExecutions).toBe(1);
    const env = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env).toMatchObject({
      ALLOWED_ORGS: "lgtmoose",
      LGTMOOSE_SHADOW: "true",
      RECONCILE_LOOKBACK_HOURS: "24",
      RECONCILE_INTERVAL_MINUTES: "30",
    });
  });

  it("may send to the job queue and read the database and App secrets, and nothing else", () => {
    const [, fn] = reconciler();
    const granted = statements(getAttId(fn.Properties.Role));
    const sends = granted.filter((s) => actions([s]).includes("sqs:SendMessage"));
    expect(sends.map((s) => JSON.stringify(s.Resource))).toEqual([
      expect.stringContaining("JobQueue"),
    ]);
    const secrets = granted.filter((s) => actions([s]).includes("secretsmanager:GetSecretValue"));
    expect(secrets).toHaveLength(2);
    // Starting bootstraps from review history (NIC-1080) on the review workflow, looking up its
    // executions (NIC-2608), and nothing else in Step Functions.
    const states = granted.filter((s) => actions([s]).some((a) => a.startsWith("states:")));
    expect(actions(states)).toEqual(["states:StartExecution", "states:DescribeExecution"]);
    for (const statement of states) {
      expect(JSON.stringify(statement.Resource)).toContain("ReviewStateMachine");
    }
    const lookups = states.filter((s) => actions([s]).includes("states:DescribeExecution"));
    expect(JSON.stringify(lookups.map((s) => s.Resource))).toMatch(/:execution:.*:\*"/);
    expect(actions(granted)).not.toContain("sqs:ReceiveMessage");
    // In the artifact bucket, only writing the feedback report and reading batch outputs (to
    // settle spend for runs post never reached, NIC-1079): no other object, and no deletes.
    const s3 = granted.filter((s) => actions([s]).some((a) => a.startsWith("s3:")));
    const writes = s3.filter((s) => actions([s]).some((a) => a.startsWith("s3:PutObject")));
    expect(writes.length).toBeGreaterThan(0);
    for (const statement of writes) {
      expect(
        actions([statement]).every((a) => a.startsWith("s3:PutObject") || a.startsWith("s3:Abort")),
      ).toBe(true);
      expect(JSON.stringify(statement.Resource)).toContain(FEEDBACK_REPORT_KEY);
    }
    const reads = s3.filter((s) => !writes.includes(s));
    expect(reads.length).toBeGreaterThan(0);
    const seenObjects: string[] = [];
    for (const statement of reads) {
      const granted = actions([statement]);
      expect(
        granted.every(
          (a) =>
            a.startsWith("s3:GetObject") ||
            a.startsWith("s3:GetBucket") ||
            a.startsWith("s3:List") ||
            a === "s3:DeleteObject",
        ),
      ).toBe(true);
      // Objects only under runs/<id>/batches/<n>/output.json, or the CLI's bootstrap requests
      // (NIC-1080), which it also removes once read (and the bucket, for listing).
      const objects = (JSON.stringify(statement.Resource).match(/\/[^"\\]*?(?=")/g) ?? []).filter(
        (part) => part.startsWith("/") && part.length > 1,
      );
      for (const object of objects) {
        expect([
          "/runs/*/batches/*/output.json",
          // Attempt records: batches a PR author's plan paid for aren't charged (NIC-1230).
          "/runs/*/batches/*/attempts/*",
          `/${BOOTSTRAP_REQUEST_PREFIX}*`,
        ]).toContain(object);
      }
      if (granted.includes("s3:GetObject*")) seenObjects.push(...objects);
      if (granted.includes("s3:DeleteObject")) {
        expect(objects).toEqual([`/${BOOTSTRAP_REQUEST_PREFIX}*`]);
      }
      // Listing the bucket only under the requests' prefix.
      if (granted.includes("s3:ListBucket") && objects.length === 0) {
        expect(JSON.stringify(statement.Condition)).toContain(BOOTSTRAP_REQUEST_PREFIX);
      }
    }
    // It reads batch outputs and attempt records, to settle stale runs (NIC-1079, NIC-1230).
    expect(seenObjects).toEqual(
      expect.arrayContaining(["/runs/*/batches/*/output.json", "/runs/*/batches/*/attempts/*"]),
    );
  });

  it("writes the feedback report to the artifact bucket, with the config's settings", () => {
    const [, fn] = reconciler();
    const env = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env.ARTIFACT_BUCKET).toBeDefined();
    expect(env).toMatchObject({
      FEEDBACK_ACCEPTANCE_THRESHOLD: "0.5",
      FEEDBACK_MIN_SAMPLES: "3",
      FEEDBACK_MAX_COMMENTS: "100",
      // A newly 👎'd finding may complete a repeated rejection (NIC-1081).
      LGTMOOSE_LEARNINGS_REPEAT_THRESHOLD: "2",
      LGTMOOSE_MAX_PENDING_LEARNINGS: "5",
    });
  });

  it("takes its interval from the config", () => {
    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
      reconcileIntervalMinutes: 15,
    });
    const other = Template.fromStack(buildApp(config, appWithoutBundling()).workflow);
    other.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "rate(15 minutes)",
    });
  }, 120_000);
});

describe("learnings embeddings", () => {
  /** The control container's environment, its task role's statements, and the sandboxes'. */
  function inspect(from: Template) {
    const all = from.toJSON().Resources as Resources;
    const definitions = Object.values(all).filter((r) => r.Type === "AWS::ECS::TaskDefinition");
    const isControl = (r: Resources[string]) =>
      (r.Properties.ContainerDefinitions as { Name: string }[])[0]?.Name === "control";
    const definition = definitions.find(isControl);
    if (definition === undefined) throw new Error("no control task definition");
    const [container] = definition.Properties.ContainerDefinitions as {
      Environment: { Name: string; Value: unknown }[];
    }[];
    const env = Object.fromEntries((container?.Environment ?? []).map((e) => [e.Name, e.Value]));
    const policiesOf = (roleId: string) =>
      Object.values(all)
        .filter((r) => r.Type === "AWS::IAM::Policy")
        .filter((r) =>
          (r.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === roleId),
        )
        .flatMap(
          (r) =>
            (
              r.Properties.PolicyDocument as {
                Statement: { Action: string | string[]; Resource: unknown }[];
              }
            ).Statement,
        );
    const granted = policiesOf(getAttId(definition.Properties.TaskRoleArn));
    const sandboxes = definitions
      .filter((r) => !isControl(r))
      .flatMap((r) => [
        ...policiesOf(getAttId(r.Properties.TaskRoleArn)),
        ...policiesOf(getAttId(r.Properties.ExecutionRoleArn)),
      ]);
    return { env, granted, sandboxes: JSON.stringify(sandboxes) };
  }

  function build(embeddings: unknown): Template {
    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
      learnings: { embeddings },
    });
    return Template.fromStack(buildApp(config, appWithoutBundling()).workflow);
  }

  it("ranks by keyword by default, with no embeddings access", () => {
    const { env, granted } = inspect(template);
    expect(env.LGTMOOSE_EMBEDDINGS).toBe("none");
    expect(env).not.toHaveProperty("LGTMOOSE_EMBEDDINGS_SECRET_ID");
    expect(JSON.stringify(granted)).not.toContain("titan-embed");
  });

  it("lets only the control task call the Titan model it's configured with", () => {
    const { env, granted, sandboxes } = inspect(build({ provider: "bedrock" }));
    expect(env.LGTMOOSE_EMBEDDINGS).toBe("bedrock:amazon.titan-embed-text-v2:0");
    const invoke = granted.filter((s) => actions([s]).includes("bedrock:InvokeModel"));
    expect(JSON.stringify(invoke)).toContain("foundation-model/amazon.titan-embed-text-v2:0");
    expect(JSON.stringify(invoke)).not.toContain("*");
    expect(sandboxes).not.toContain("titan-embed");
  }, 120_000);

  it("gives the control task the OpenAI key by its secret's name, and only it", () => {
    const { env, granted, sandboxes } = inspect(build({ provider: "openai" }));
    expect(env).toMatchObject({
      LGTMOOSE_EMBEDDINGS: "openai:text-embedding-3-small",
      LGTMOOSE_EMBEDDINGS_SECRET_ID: SECRET_NAMES.openAiEmbeddings,
    });
    const reads = granted.filter((s) => actions([s]).includes("secretsmanager:GetSecretValue"));
    expect(JSON.stringify(reads)).toContain(SECRET_NAMES.openAiEmbeddings);
    expect(sandboxes).not.toContain(SECRET_NAMES.openAiEmbeddings);
  }, 120_000);

  // Ticket coverage (NIC-839) follows the same rule: the control task reads the ticket system's
  // key; no sandbox role or task can.
  it("reads no tickets by default, with no Linear key access", () => {
    const { env, granted, sandboxes } = inspect(template);
    expect(env.LGTMOOSE_TICKETS).toBe("none");
    expect(env).not.toHaveProperty("LGTMOOSE_TICKETS_SECRET_ID");
    expect(JSON.stringify(granted)).not.toContain(SECRET_NAMES.linearTickets);
    expect(sandboxes).not.toContain(SECRET_NAMES.linearTickets);
  });

  it("gives the control task the Linear key by its secret's name, and only it", () => {
    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
      tickets: { provider: "linear", maxPerPullRequest: 2, teamKeys: ["eng"] },
    });
    const other = Template.fromStack(buildApp(config, appWithoutBundling()).workflow);
    const { env, granted, sandboxes } = inspect(other);
    expect(env).toMatchObject({
      LGTMOOSE_TICKETS: "linear",
      LGTMOOSE_TICKETS_SECRET_ID: SECRET_NAMES.linearTickets,
      LGTMOOSE_TICKETS_MAX: "2",
      LGTMOOSE_TICKETS_TEAMS: "ENG",
      LGTMOOSE_TICKETS_PUBLIC_DETAILS: "false",
    });
    const reads = granted.filter((s) => actions([s]).includes("secretsmanager:GetSecretValue"));
    expect(JSON.stringify(reads)).toContain(SECRET_NAMES.linearTickets);
    expect(sandboxes).not.toContain(SECRET_NAMES.linearTickets);
    // The reconciler only learns that they're on, to check the overrides (NIC-2489).
    const functions = Object.values(other.findResources("AWS::Lambda::Function"));
    const reconciler = functions.find((fn) =>
      JSON.stringify(fn.Properties).includes("RECONCILE_LOOKBACK_HOURS"),
    );
    const variables = reconciler?.Properties.Environment.Variables as Record<string, unknown>;
    expect(Object.keys(variables).filter((name) => name.includes("TICKETS"))).toEqual([
      "LGTMOOSE_TICKETS",
    ]);
    expect(variables.LGTMOOSE_TICKETS).toBe("linear");
  }, 120_000);

  it("wires ARTIFACT_KMS_KEY_ID, LGTMOOSE_TENANT_ROLE_ARN, and tenants/* IAM scopes in multiTenant mode", () => {
    const config = parseDeployConfig({
      allowedOrgs: ["lgtmoose"],
      providers: [
        { id: "claude", harness: "claude-code", auth: "oauth-token" },
        {
          id: "codex-personal",
          harness: "codex",
          credentials: "personal",
          auth: ["chatgpt-login", "api-key"],
        },
      ],
    });
    const mt = buildApp(config, appWithoutBundling(), { multiTenant: true });
    const wf = Template.fromStack(mt.workflow).toJSON().Resources as Resources;

    const controlDef = Object.values(wf).find(
      (r) =>
        r.Type === "AWS::ECS::TaskDefinition" &&
        (r.Properties.ContainerDefinitions as { Name: string }[])[0]?.Name === "control",
    );
    expect(controlDef).toBeDefined();
    const controlEnv = Object.fromEntries(
      (
        (
          controlDef!.Properties.ContainerDefinitions as {
            Environment: { Name: string; Value: unknown }[];
          }[]
        )[0]?.Environment ?? []
      ).map((e) => [e.Name, e.Value]),
    );
    expect(controlEnv.ARTIFACT_KMS_KEY_ID).toBeDefined();
    expect(controlEnv.LGTMOOSE_TENANT_ROLE_ARN).toBeDefined();
    expect(controlEnv.MULTI_TENANT).toBe("true");

    for (const [label, match] of [
      ["Dispatch", "STATE_MACHINE_ARN"],
      ["Conversation", "LGTMOOSE_COMMAND_HINT"],
      ["Reconcile", "RECONCILE_LOOKBACK_HOURS"],
      ["LearningsSync", "LGTMOOSE_COMMAND_ALIASES"],
    ] as const) {
      const fn = Object.values(wf).find(
        (r) =>
          r.Type === "AWS::Lambda::Function" &&
          JSON.stringify(r.Properties.Environment).includes(match) &&
          (label !== "LearningsSync" ||
            JSON.stringify(r.Properties.Description ?? "").includes("learnings sync")),
      );
      const vars = (fn?.Properties.Environment as { Variables?: Record<string, unknown> })
        ?.Variables;
      expect(vars?.MULTI_TENANT, `${label} missing MULTI_TENANT`).toBe("true");
    }
    const wfPolicies = JSON.stringify(
      Object.values(wf).filter((r) => r.Type === "AWS::IAM::Policy"),
    );
    expect(wfPolicies).toContain("s3:DeleteObject*");
    expect(wfPolicies).toContain("secretsmanager:DeleteSecret");
    expect(wfPolicies).toContain("secretsmanager:ResourceTag/tenant_id");
    expect(wfPolicies).toContain("kms:DeleteAlias");
    expect(wfPolicies).toContain("kms:RevokeGrant");

    // State machine threads tenantId through map selectors, presign/outcome, broker, and control overrides.
    const mtMachine = Object.values(wf).find((r) => r.Type === "AWS::StepFunctions::StateMachine");
    const mtDefParts =
      (
        mtMachine?.Properties.DefinitionString as { "Fn::Join"?: [string, unknown[]] } | undefined
      )?.["Fn::Join"]?.[1] ?? [];
    const mtDef = JSON.parse(
      mtDefParts.map((part) => (typeof part === "string" ? part : "REF")).join(""),
    ) as ReturnType<typeof definition>;
    expect(mtDef.States.Batches?.ItemSelector).toMatchObject({
      "tenantId.$": "$.prepared.tenantId",
    });
    expect(mtDef.States.Verify?.ItemSelector).toMatchObject({
      "tenantId.$": "$.prepared.tenantId",
    });
    for (const stateName of ["PlanVerification", "Post", "MarkFailed"]) {
      expect(overrides(mtDef.States[stateName]).LGTMOOSE_JOB).toBe(
        "$:States.JsonToString($$.Execution.Input)",
      );
    }
    const mtBatch = mtDef.States.Batches?.ItemProcessor?.States ?? {};
    expect(mtBatch.CheckOutcome?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    expect(mtBatch.RecordFailed?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    const mtAttempt = mtBatch.Attempt?.Branches?.[0]?.States ?? {};
    expect(mtAttempt.Lease?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    expect(mtAttempt.Presign?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    expect(mtAttempt.Release?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    expect(mtBatch.PersonalExhausted?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    expect(mtBatch.PersonalWaitCheck?.Parameters).toMatchObject({ "tenantId.$": "$.tenantId" });
    const mtPersonAttempt = mtBatch["Attempt-Person-codex-personal"]?.Branches?.[0]?.States ?? {};
    expect(mtPersonAttempt["Lease-Person-codex-personal"]?.Parameters).toMatchObject({
      "tenantId.$": "$.tenantId",
    });
    expect(mtPersonAttempt["Presign-Person-codex-personal"]?.Parameters).toMatchObject({
      "tenantId.$": "$.tenantId",
    });
    expect(mtPersonAttempt["Release-Person-codex-personal"]?.Parameters).toMatchObject({
      "tenantId.$": "$.tenantId",
    });

    const presignFn = Object.entries(wf).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("ReviewPresignFunction"),
    )?.[1];
    const presignEnv = (presignFn?.Properties.Environment as { Variables: Record<string, unknown> })
      ?.Variables;
    expect(presignEnv?.ARTIFACT_KMS_KEY_ID).toBeDefined();

    // Personal handoff KMS policies on sandbox task role and broker include tenant_id in multi-tenant mode.
    const personalTask = Object.values(wf).find(
      (r) =>
        r.Type === "AWS::ECS::TaskDefinition" &&
        (
          r.Properties.ContainerDefinitions as {
            Environment?: { Name: string; Value: unknown }[];
          }[]
        )[0]?.Environment?.some(
          (e) => e.Name === "LGTMOOSE_PROVIDER" && e.Value === "codex-personal",
        ),
    );
    expect(personalTask).toBeDefined();
    const personalPolicies = Object.values(wf)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .filter((p) =>
        (p.Properties.Roles as { Ref: string }[]).some(
          (role) => role.Ref === getAttId(personalTask!.Properties.TaskRoleArn),
        ),
      );
    expect(JSON.stringify(personalPolicies)).toContain('"tenant_id"');
    const brokerPolicies = Object.values(wf)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .filter((p) =>
        (p.Properties.Roles as { Ref: string }[]).some((role) =>
          role.Ref.startsWith("ReviewBrokerFunctionServiceRole"),
        ),
      );
    expect(JSON.stringify(brokerPolicies)).toContain('"tenant_id"');
    expect(JSON.stringify(brokerPolicies)).toContain("lgtmoose/tenant/*");
    expect(JSON.stringify(brokerPolicies)).toContain("sts:AssumeRole");
    expect(JSON.stringify(brokerPolicies)).toContain("sts:ExternalId");

    // Multi-tenant BrokerFunction runs in the VPC with control SG and DB credentials for BYO lookups.
    const mtBrokerEntry = Object.entries(wf).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("ReviewBrokerFunction"),
    );
    expect(mtBrokerEntry).toBeDefined();
    const mtBroker = mtBrokerEntry![1];
    expect(mtBroker.Properties.VpcConfig).toMatchObject({
      SecurityGroupIds: [expect.objectContaining({ "Fn::ImportValue": expect.any(String) })],
      SubnetIds: expect.any(Array),
    });
    expect(JSON.stringify(mtBroker.Properties.VpcConfig)).toContain("ControlSg");
    expect(JSON.stringify(mtBroker.Properties.VpcConfig)).toContain("appSubnet");
    const mtBrokerVars = (
      mtBroker.Properties.Environment as { Variables?: Record<string, unknown> }
    )?.Variables;
    expect(mtBrokerVars).toMatchObject({
      MULTI_TENANT: "true",
      DATABASE_NAME: "lgtmoose",
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    });
    // What it prices its shared pool keys' batches by (NIC-2455).
    expect(JSON.parse(String(mtBrokerVars?.LGTMOOSE_BUDGETS))).toMatchObject({ prices: {} });
    expect(JSON.parse(String(mtBrokerVars?.LGTMOOSE_RUNTIME_PROVIDERS))).toMatchObject({
      claude: { harness: "claude-code", credentials: "shared" },
    });
    expect(mtBrokerVars?.DATABASE_SECRET_ARN).toBeDefined();
    expect(JSON.stringify(brokerPolicies)).toContain("secretsmanager:GetSecretValue");
    expect(JSON.stringify(brokerPolicies)).toContain("DatabaseSecret");

    // Self-hosted (lean) BrokerFunction keeps no VPC, no DB env vars, and no databaseSecret grant.
    const leanBrokerEntry = Object.entries(resources).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("ReviewBrokerFunction"),
    );
    expect(leanBrokerEntry).toBeDefined();
    const leanBroker = leanBrokerEntry![1];
    expect(leanBroker.Properties.VpcConfig).toBeUndefined();
    const leanBrokerVars = (
      leanBroker.Properties.Environment as { Variables?: Record<string, unknown> }
    )?.Variables;
    expect(leanBrokerVars?.DATABASE_SECRET_ARN).toBeUndefined();
    expect(leanBrokerVars?.DATABASE_NAME).toBeUndefined();
    expect(leanBrokerVars?.LGTMOOSE_BUDGETS).toBeUndefined();
    expect(leanBrokerVars?.NODE_EXTRA_CA_CERTS).toBeUndefined();
    const leanBrokerPolicies = statements(getAttId(leanBroker.Properties.Role));
    expect(JSON.stringify(leanBrokerPolicies)).not.toContain("DatabaseSecret");
  }, 120_000);

  it("wires BrokerFunction with VPC, DB secret, and RDS CA in cloud profile deployments (NIC-1554)", () => {
    const cloudConfig = parseDeployConfig({
      profile: "cloud",
      region: "us-east-1",
      providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
    });
    const cloud = buildApp(cloudConfig, appWithoutBundling());
    const cloudWf = Template.fromStack(cloud.workflow);
    cloudWf.hasResourceProperties("AWS::Lambda::Function", {
      Description: "Leases the reviewers' model credentials around each sandbox task.",
      VpcConfig: {
        SecurityGroupIds: Match.anyValue(),
        SubnetIds: Match.anyValue(),
      },
      Environment: {
        Variables: Match.objectLike({
          MULTI_TENANT: "true",
          DATABASE_SECRET_ARN: Match.anyValue(),
          DATABASE_NAME: "lgtmoose",
          NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
        }),
      },
    });
    const wfResources = cloudWf.toJSON().Resources as Resources;
    const broker = Object.entries(wfResources).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("ReviewBrokerFunction"),
    );
    expect(broker).toBeDefined();
    const brokerRoleId = getAttId(broker![1].Properties.Role);
    const brokerPolicies = Object.values(wfResources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .filter((p) => (p.Properties.Roles as { Ref: string }[]).some((r) => r.Ref === brokerRoleId));
    expect(JSON.stringify(brokerPolicies)).toContain("DatabaseSecret");
    expect(JSON.stringify(brokerPolicies)).toContain("secretsmanager:GetSecretValue");
    expect(JSON.stringify(brokerPolicies)).toContain("lgtmoose/tenant/*");
  }, 120_000);

  it("wires Bedrock leasing, BYO handoffs, ByoCredentialPaused fail-closed catch, and $.lease threading in cloud mode (NIC-1554 Part B)", () => {
    const cloudConfig = parseDeployConfig({
      profile: "cloud",
      region: "us-east-1",
      providers: [
        { id: "claude", harness: "claude-code", auth: "api-key" },
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
      ],
    });
    const cloud = buildApp(cloudConfig, appWithoutBundling());
    const netResources = Template.fromStack(cloud.network).toJSON().Resources as Resources;
    const kmsEndpoints = Object.values(netResources).filter(
      (r) =>
        r.Type === "AWS::EC2::VPCEndpoint" &&
        JSON.stringify(r.Properties.ServiceName).includes(".kms"),
    );
    expect(kmsEndpoints).toHaveLength(1);

    const proxyResources = Template.fromStack(cloud.proxy).toJSON().Resources as Resources;
    const proxyTask = Object.values(proxyResources).find(
      (r) => r.Type === "AWS::ECS::TaskDefinition",
    );
    const proxyEnv = (
      proxyTask?.Properties.ContainerDefinitions as {
        Environment?: { Name: string; Value: string }[];
      }[]
    )?.[0]?.Environment;
    const allowedHosts = proxyEnv?.find((e) => e.Name === "ALLOWED_HOSTS")?.Value ?? "";
    expect(allowedHosts).toContain("bedrock-runtime.us-west-2.amazonaws.com");
    expect(allowedHosts).toContain("bedrock.eu-west-1.amazonaws.com");

    const wfResources = Template.fromStack(cloud.workflow).toJSON().Resources as Resources;
    const brokerEntry = Object.entries(wfResources).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("ReviewBrokerFunction"),
    );
    expect(brokerEntry).toBeDefined();
    const brokerVars = (
      brokerEntry![1].Properties.Environment as { Variables?: Record<string, unknown> }
    )?.Variables;
    expect(brokerVars?.LGTMOOSE_BYO_HANDOFF_KMS_KEY).toBeDefined();
    const brokerCreds = JSON.parse(String(brokerVars?.LGTMOOSE_CREDENTIALS)) as Record<
      string,
      Record<string, unknown>
    >;
    expect(brokerCreds.bedrock).toMatchObject({ harness: "claude-code", auth: "bedrock" });
    expect(brokerCreds.bedrock?.secretId).toBeUndefined();

    // Shared sandboxes get LGTMOOSE_BYO_HANDOFF=1 and kms.<region>.amazonaws.com in NO_PROXY.
    const sandboxDefs = Object.entries(wfResources).filter(
      ([id, r]) => r.Type === "AWS::ECS::TaskDefinition" && id.startsWith("Sandbox"),
    );
    expect(sandboxDefs).toHaveLength(2);
    for (const [, def] of sandboxDefs) {
      const [container] = def.Properties.ContainerDefinitions as {
        Environment: { Name: string; Value: unknown }[];
      }[];
      const envMap = Object.fromEntries(container!.Environment.map((e) => [e.Name, e.Value]));
      expect(envMap.LGTMOOSE_BYO_HANDOFF).toBe("1");
      expect(String(envMap.NO_PROXY)).toContain("kms.us-east-1.amazonaws.com");
    }

    // PresignerRole and BrokerFunction both receive tenant-scoped credentials/handoffs/* S3 grants.
    const presignerPolicies = Object.values(wfResources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .filter((p) => JSON.stringify(p.Properties.Roles ?? []).includes("ReviewPresignerRole"));
    expect(JSON.stringify(presignerPolicies)).toContain("credentials/handoffs/*");

    // ReviewWorkflow wraps Bedrock in Lease/Release, catches ByoCredentialPaused BEFORE States.ALL,
    // threads $.lease.handoff into Presign, and threads $.lease.isByo / billingSource into CheckOutcome.
    const [sm] = Object.values(wfResources).filter(
      (r) => r.Type === "AWS::StepFunctions::StateMachine",
    );
    const joined = (sm!.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] })[
      "Fn::Join"
    ][1]
      .map((part) => (typeof part === "string" ? part : "REF"))
      .join("");
    const parsedDef = JSON.parse(joined) as {
      States: {
        Batches: {
          ItemProcessor: {
            States: Record<
              string,
              {
                Type: string;
                Error?: string;
                ResultPath?: string;
                ResultSelector?: Record<string, string>;
                Retry?: { ErrorEquals: string[]; MaxAttempts?: number }[];
                Catch?: { ErrorEquals: string[]; Next: string }[];
                Parameters?: Record<string, unknown>;
                Branches?: {
                  States: Record<string, { Parameters?: Record<string, unknown> }>;
                }[];
              }
            >;
          };
        };
      };
    };
    const batchStates = parsedDef.States.Batches.ItemProcessor.States;
    expect(batchStates.ByoCredentialPaused).toMatchObject({
      Type: "Fail",
      Error: "Lgtmoose.ByoCredentialPaused",
    });

    for (const [attemptName, branchSuffix] of [
      ["Attempt", ""],
      ["Attempt-bedrock", "-bedrock"],
    ] as const) {
      const attempt = batchStates[attemptName]!;
      expect(attempt.ResultPath).toBe("$.lease");
      expect(attempt.ResultSelector).toEqual({
        "isByo.$": "$[0].lease.isByo",
        "billingSource.$": "$[0].lease.billingSource",
      });
      expect(attempt.Retry?.[0]?.ErrorEquals).toContain("Lgtmoose.ByoCredentialPaused");
      expect(attempt.Retry?.[0]?.ErrorEquals).toContain("Lgtmoose.CommercialPoolExhausted");
      expect(attempt.Retry?.[0]?.MaxAttempts).toBe(0);
      expect(attempt.Catch?.[0]).toMatchObject({
        ErrorEquals: ["Lgtmoose.ByoCredentialPaused"],
        Next: "ByoCredentialPaused",
      });
      // An attempt that failed for good on the tenant's own key is recorded as one (NIC-2467): its
      // error ends in the lease's billing source.
      expect(attempt.Catch?.slice(1)).toMatchObject([
        {
          ErrorEquals: ["Lgtmoose.SandboxFailed.byo"],
          Next: `RecordFailedOwnKey${branchSuffix}`,
        },
        { ErrorEquals: ["States.ALL"], Next: `RecordFailed${branchSuffix}` },
      ]);

      const branchStates = attempt.Branches?.[0]?.States ?? {};
      expect(branchStates[`Lease${branchSuffix}`]).toBeDefined();
      expect(branchStates[`Release${branchSuffix}`]).toBeDefined();
      expect(branchStates[`Presign${branchSuffix}`]?.Parameters).toMatchObject({
        "handoff.$": "$.lease.handoff",
        providerId: branchSuffix === "" ? "claude" : "bedrock",
      });

      const outcome = batchStates[`CheckOutcome${branchSuffix}`]!;
      expect(outcome.Parameters).toMatchObject({
        "isByo.$": "$.lease.isByo",
        "billingSource.$": "$.lease.billingSource",
      });
      const recordFailed = batchStates[`RecordFailed${branchSuffix}`]!;
      expect(recordFailed.Parameters).toBeDefined();
      expect(JSON.stringify(recordFailed.Parameters)).not.toContain("$.lease");
      const recordOwn = batchStates[`RecordFailedOwnKey${branchSuffix}`]!;
      expect(recordOwn).toEqual({
        ...recordFailed,
        Parameters: { ...recordFailed.Parameters, isByo: true, billingSource: "byo" },
      });
      expect(branchStates[`AttemptFailed${branchSuffix}`]).toMatchObject({
        Type: "Fail",
        ErrorPath: "States.Format('Lgtmoose.SandboxFailed.{}', $.lease.billingSource)",
      });
    }

    // Multi-tenant BrokerFunction receives commercial-pool S3 + provider secret reads, and Cloud
    // deploys the 4 CommercialPool CloudWatch alarms while standard self-hosted deploys none.
    const brokerPolicies = Object.values(wfResources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .filter((p) =>
        JSON.stringify(p.Properties.Roles ?? []).includes("ReviewBrokerFunctionServiceRole"),
      );
    expect(JSON.stringify(brokerPolicies)).toContain("credentials/commercial-pool/*");
    expect(JSON.stringify(brokerPolicies)).toContain("lgtmoose/provider/*");

    const cloudAlarms = Object.entries(wfResources)
      .filter(([, r]) => r.Type === "AWS::CloudWatch::Alarm")
      .map(([id, r]) => ({ id, props: r.Properties }));
    for (const prefix of [
      "CommercialPoolExhaustedAlarm",
      "CommercialPoolFailoverAlarm",
      "CommercialPoolKeyExhaustedAlarm",
      "CommercialPoolSpendWarningAlarm",
      "TimeToFirstCommentSloAlarm",
      "ReviewSuccessRateSloAlarm",
      "RetentionSweepMissingAlarm",
    ]) {
      expect(
        cloudAlarms.some(({ id }) => id.startsWith(prefix)),
        prefix,
      ).toBe(true);
    }

    const sloAlarm = cloudAlarms.find(({ id }) => id.startsWith("TimeToFirstCommentSloAlarm"));
    expect(sloAlarm?.props).toMatchObject({
      MetricName: "TimeToFirstCommentMs",
      Namespace: "LGTMoose",
      Dimensions: [{ Name: "Scope", Value: "fair_scheduler" }],
      ExtendedStatistic: "p95",
      Period: 300,
      Threshold: 300_000,
      EvaluationPeriods: 2,
      ComparisonOperator: "GreaterThanThreshold",
    });

    const successRateAlarm = cloudAlarms.find(({ id }) =>
      id.startsWith("ReviewSuccessRateSloAlarm"),
    );
    expect(successRateAlarm?.props).toMatchObject({
      Threshold: 98,
      EvaluationPeriods: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "notBreaching",
      Metrics: expect.arrayContaining([
        expect.objectContaining({
          Expression: "100 - (100 * FILL(failed, 0) / MAX([FILL(started, 0), 1]))",
        }),
        expect.objectContaining({
          Id: "started",
          MetricStat: expect.objectContaining({
            Period: 900,
            Stat: "Sum",
            Metric: expect.objectContaining({
              Namespace: "AWS/States",
              MetricName: "ExecutionsStarted",
            }),
          }),
        }),
        expect.objectContaining({
          Id: "failed",
          MetricStat: expect.objectContaining({
            Period: 900,
            Stat: "Sum",
            Metric: expect.objectContaining({
              Namespace: "AWS/States",
              MetricName: "ExecutionsFailed",
            }),
          }),
        }),
      ]),
    });

    const retentionAlarm = cloudAlarms.find(({ id }) =>
      id.startsWith("RetentionSweepMissingAlarm"),
    );
    expect(retentionAlarm?.props).toMatchObject({
      MetricName: "RetentionSweepCompleted",
      Namespace: "LGTMoose",
      Dimensions: [{ Name: "Scope", Value: "retention_sweep" }],
      Statistic: "Sum",
      Period: 86_400,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "breaching",
    });

    const cloudMachine = parsedDef as unknown as {
      States: {
        Prepare: {
          Parameters?: {
            Overrides?: {
              ContainerOverrides?: { Environment?: { Name: string; Value: string }[] }[];
            };
          };
        };
        Batches: { MaxConcurrency?: number; MaxConcurrencyPath?: string };
      };
    };
    expect(cloudMachine.States.Batches.MaxConcurrencyPath).toBe("$.prepared.maxConcurrentBatches");
    expect(cloudMachine.States.Batches.MaxConcurrency).toBeUndefined();
    expect(
      cloudMachine.States.Prepare.Parameters?.Overrides?.ContainerOverrides?.[0]?.Environment,
    ).toContainEqual({ Name: "LGTMOOSE_MAX_CONCURRENCY", Value: expect.stringMatching(/^\d+$/) });

    const std = buildApp(
      parseDeployConfig({
        allowedOrgs: ["lgtmoose"],
        providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
      }),
      appWithoutBundling(),
    );
    const stdTemplate = Template.fromStack(std.workflow);
    expect(
      Object.keys(stdTemplate.findResources("AWS::CloudWatch::Alarm")).some(
        (id) =>
          id.startsWith("CommercialPool") ||
          id.startsWith("TimeToFirstCommentSloAlarm") ||
          id.startsWith("ReviewSuccessRateSloAlarm") ||
          id.startsWith("RetentionSweepMissingAlarm"),
      ),
    ).toBe(false);
    expect(JSON.stringify(stdTemplate.findResources("AWS::IAM::Policy"))).not.toContain(
      "credentials/commercial-pool/*",
    );

    const stdSm = Object.values(stdTemplate.findResources("AWS::StepFunctions::StateMachine"))[0]!;
    const stdJoined = (stdSm.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] })[
      "Fn::Join"
    ][1]
      .map((part) => (typeof part === "string" ? part : "REF"))
      .join("");
    const stdDef = JSON.parse(stdJoined) as {
      States: { Batches: { MaxConcurrency?: number; MaxConcurrencyPath?: string } };
    };
    expect(stdDef.States.Batches.MaxConcurrency).toBeGreaterThan(0);
    expect(stdDef.States.Batches.MaxConcurrencyPath).toBeUndefined();

    // Cloud mode deploys QueueRefreshFunction, QueueRefreshTriggerQueue, and a 1-minute
    // EventBridge Schedule; self-hosted standard deploys none of them (NIC-1565).
    const cloudQueueRefreshFn = Object.entries(wfResources).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("QueueRefreshFunction"),
    );
    expect(cloudQueueRefreshFn).toBeDefined();
    const cloudSchedules = Object.entries(wfResources)
      .filter(([, r]) => r.Type === "AWS::Scheduler::Schedule")
      .map(([id, r]) => ({ id, expression: r.Properties.ScheduleExpression }));
    expect(cloudSchedules).toContainEqual(
      expect.objectContaining({
        id: expect.stringMatching(/^QueueRefreshSchedule/),
        expression: "rate(1 minute)",
      }),
    );

    const stdResources = stdTemplate.toJSON().Resources as Resources;
    expect(Object.keys(stdResources).some((id) => id.startsWith("QueueRefresh"))).toBe(false);
    const stdSchedules = Object.entries(stdResources)
      .filter(([, r]) => r.Type === "AWS::Scheduler::Schedule")
      .map(([, r]) => r.Properties.ScheduleExpression);
    expect(stdSchedules).not.toContain("rate(1 minute)");
  }, 120_000);
});
