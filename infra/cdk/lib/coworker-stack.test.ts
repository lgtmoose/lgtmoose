import { Annotations, Match, Template } from "aws-cdk-lib/assertions";
import { STACK_NAMES, parseDeployConfig } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp, type LgtmooseStacks } from "./app.js";
import { restoredDatabaseId } from "./coworker-stack.js";
import { EXAMPLE_CONFIG } from "./load-config.js";
import { appWithoutBundling } from "./test-utils.js";

/** A coworker section with the model an enabled coworker needs. */
const MODEL = {
  id: "test-model",
  pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheWritePerMTok: 3.75, cacheReadPerMTok: 0.3 },
};

function build(
  coworker: Record<string, unknown> | undefined,
  alarms: Record<string, string> = { email: "alarms@example.com" },
): LgtmooseStacks {
  const config = parseDeployConfig({
    ...EXAMPLE_CONFIG,
    alarms,
    ...(coworker === undefined ? {} : { coworker }),
  });
  return buildApp(config, appWithoutBundling());
}

/** Every stack's template by stack name. */
function templates(stacks: LgtmooseStacks): Map<string, unknown> {
  const assembly = stacks.app.synth();
  return new Map(assembly.stacks.map((stack) => [stack.stackName, stack.template]));
}

describe("the coworker stack", () => {
  let off: Map<string, unknown>;
  let on: LgtmooseStacks;
  let onTemplates: Map<string, unknown>;

  // Two full synths, shared by every test.
  beforeAll(() => {
    off = templates(build(undefined));
    on = build({ enabled: true, model: MODEL });
    onTemplates = templates(on);
  }, 120_000);

  it("is off by default", () => {
    expect(off.has(STACK_NAMES.coworker)).toBe(false);
    expect(parseDeployConfig(EXAMPLE_CONFIG).coworker).toMatchObject({ enabled: false });
  });

  it("warns of a source on a port the worker's security group doesn't open (NIC-2057)", () => {
    const warnings = (url: string) => {
      const sources = [{ name: "linear", url }];
      const allowedTools = ["linear__list_issues"];
      const admins = ["U01ABCDEF"];
      const stack = build({ enabled: true, model: MODEL, admins, sources, allowedTools }).coworker!;
      return Annotations.fromStack(stack).findWarning("*", Match.anyValue());
    };
    expect(warnings("https://mcp.example.com:443/mcp")).toEqual([]);
    expect(JSON.stringify(warnings("https://mcp.example.com:8443/mcp"))).toContain(
      "can only reach port 443",
    );
  }, 60_000);

  it("warns of a source with no allowed tool (NIC-2216)", () => {
    const stack = build({
      enabled: true,
      model: MODEL,
      sources: [{ name: "linear", url: "https://mcp.example.com/mcp" }],
    }).coworker!;
    expect(
      JSON.stringify(Annotations.fromStack(stack).findWarning("*", Match.anyValue())),
    ).toContain("lists no");
  }, 60_000);

  it("refuses to deploy a config too long for a function's environment, naming the settings (NIC-2058)", () => {
    const errors = (tools: number, purge = false) => {
      const allowedTools = Array.from({ length: tools }, (_, i) => `linear__read_tool_number_${i}`);
      const coworker = { enabled: true, model: MODEL, allowedTools };
      const app = appWithoutBundling();
      if (purge) app.node.setContext("lgtmoose:purge", "true");
      const stack = buildApp(parseDeployConfig({ ...EXAMPLE_CONFIG, coworker }), app).coworker!;
      return JSON.stringify(Annotations.fromStack(stack).findError("*", Match.anyValue()));
    };
    expect(errors(80)).toBe("[]");
    expect(errors(120)).toContain("Fewer entries in coworker.allowedTools");
    // `lgtmoose destroy --purge` redeploys the stack first.
    expect(errors(120, true)).toBe("[]");
  }, 60_000);

  it("changes none of the reviewer's stacks when it's on", () => {
    expect([...onTemplates.keys()].sort()).toEqual([...off.keys(), STACK_NAMES.coworker].sort());
    for (const [name, template] of off) {
      expect(onTemplates.get(name), name).toEqual(template);
    }
  });

  it("takes nothing from another stack, so one left deployed blocks no other", () => {
    expect(JSON.stringify(onTemplates.get(STACK_NAMES.coworker))).not.toContain("Fn::ImportValue");
  });

  it("deploys after every stack of the reviewer, so its failure leaves them deployed (NIC-2349)", () => {
    const { stacks } = on.app.synth();
    const after = new Set<string>();
    const visit = (id: string) => {
      const stack = stacks.find((one) => one.id === id);
      for (const dependency of stack?.dependencies ?? []) {
        if (after.has(dependency.id)) continue;
        after.add(dependency.id);
        visit(dependency.id);
      }
    };
    visit(STACK_NAMES.coworker);
    expect([...after]).toEqual(expect.arrayContaining([...off.keys()]));
  });

  it("runs the worker from an encrypted queue with a dead-letter queue and alarm", () => {
    const template = Template.fromStack(on.coworker!);
    // The turn queue, its dead-letter queue and the spend export queue (NIC-1635).
    template.resourceCountIs("AWS::SQS::Queue", 3);
    template.hasResourceProperties("AWS::SQS::Queue", {
      SqsManagedSseEnabled: true,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }),
    });
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs24.x",
      Architectures: ["arm64"],
    });
    // The chat credentials, the grant key and the database's generated credentials.
    template.resourceCountIs("AWS::SecretsManager::Secret", 3);
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateNumberOfMessagesVisible",
      Threshold: 0,
    });
  });

  it("keeps its own Postgres in its own VPC, reachable only from the worker", () => {
    const template = Template.fromStack(on.coworker!);
    template.resourceCountIs("AWS::EC2::VPC", 1);
    template.hasResourceProperties("AWS::EC2::VPC", { CidrBlock: "10.1.0.0/16" });
    template.resourceCountIs("AWS::RDS::DBInstance", 1);
    // Its id never changes without a restore: a new id would replace the database with an empty one.
    expect(Object.keys(template.findResources("AWS::RDS::DBInstance"))[0]).toMatch(
      /^Database[0-9A-F]{8}$/,
    );
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      Engine: "postgres",
      DBInstanceClass: "db.t4g.micro",
      DBName: "coworker",
      AllocatedStorage: "20",
      MaxAllocatedStorage: 50,
      PubliclyAccessible: false,
      StorageEncrypted: true,
      MultiAZ: false,
      DeletionProtection: true,
    });
    template.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Snapshot" });
    // Its credential outlives the stack with the snapshot, and the snapshot names it.
    template.hasResource("AWS::SecretsManager::Secret", {
      DeletionPolicy: "Retain",
      Properties: Match.objectLike({
        Tags: Match.arrayWith([{ Key: "lgtmoose:stack", Value: "Lgtmoose-Coworker" }]),
      }),
    });
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      Tags: Match.arrayWith([
        { Key: "lgtmoose:credentials-secret", Value: { Ref: Match.stringLikeRegexp("Secret") } },
      ]),
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "FreeStorageSpace",
      ComparisonOperator: "LessThanThreshold",
    });
    template.hasResourceProperties("AWS::RDS::DBParameterGroup", {
      Parameters: { "rds.force_ssl": "1" },
    });
    // The database takes Postgres from the worker's security group and nothing else.
    const ingress = template.findResources("AWS::EC2::SecurityGroupIngress", {
      Properties: { FromPort: 5432 },
    });
    expect(Object.keys(ingress)).toHaveLength(1);
    expect(JSON.stringify(Object.values(ingress)[0])).toContain("WorkerSg");
    template.hasResourceProperties("AWS::RDS::DBSubnetGroup", Match.anyValue());
  });

  it("keeps 7 days of backups, which the privacy doc's backup window rests on (NIC-1665)", () => {
    // docs/coworker-privacy.md promises this: change both together.
    Template.fromStack(on.coworker!).hasResourceProperties("AWS::RDS::DBInstance", {
      BackupRetentionPeriod: 7,
    });
  });

  it("puts the worker in the VPC, out through one NAT instance, with the database's address", () => {
    const template = Template.fromStack(on.coworker!);
    template.resourceCountIs("AWS::EC2::NatGateway", 0);
    template.resourceCountIs("AWS::EC2::Instance", 1);
    template.hasResourceProperties("AWS::EC2::Instance", { InstanceType: "t4g.micro" });
    template.hasResourceProperties("AWS::Lambda::Function", {
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
      Environment: {
        Variables: Match.objectLike({
          COWORKER_DATABASE_NAME: "coworker",
          COWORKER_DATABASE_HOST: Match.anyValue(),
          COWORKER_DATABASE_SECRET_ARN: Match.anyValue(),
        }),
      },
    });
  });

  it("gives the worker its settings, the chat secret and time for the longest turn", () => {
    const template = Template.fromStack(on.coworker!);
    const workers = template.findResources("AWS::Lambda::Function", {
      Properties: {
        Environment: {
          Variables: {
            COWORKER_CONFIG: Match.anyValue(),
            COWORKER_CHAT_SECRET_ARN: Match.anyValue(),
          },
        },
      },
    });
    // The chat endpoint and the weekly summary have both too: the worker is the one the turn
    // queue feeds.
    const mappings = Object.values(
      template.findResources("AWS::Lambda::EventSourceMapping", {
        Properties: {
          EventSourceArn: { "Fn::GetAtt": [Match.stringLikeRegexp("^TurnQueue"), "Arn"] },
        },
      }),
    ) as { Properties: { FunctionName: { Ref: string } } }[];
    expect(mappings).toHaveLength(1);
    const worker = workers[mappings[0]!.Properties.FunctionName.Ref] as {
      Properties: {
        Timeout: number;
        Role: { "Fn::GetAtt": [string, string] };
        Environment: { Variables: Record<string, unknown> };
      };
    };
    expect(worker).toBeDefined();
    const variables = worker.Properties.Environment.Variables;
    expect(JSON.parse(variables.COWORKER_CONFIG as string)).toMatchObject({
      enabled: true,
      model: { id: "test-model", provider: "anthropic" },
      caps: { maxSeconds: 120 },
    });
    expect(variables.COWORKER_CHAT_SECRET_ARN).toEqual({
      Ref: expect.stringMatching(/^ChatSecret/),
    });
    // The worker opens people's sign-ins to custom sources with the generated grant key (NIC-1871).
    expect(variables.COWORKER_GRANT_KEY_SECRET_ARN).toEqual({
      Ref: expect.stringMatching(/^GrantKeySecret/),
    });
    // A worker short of time sends a fresh wake-up to its own queue (NIC-1676).
    expect(variables.COWORKER_TURN_QUEUE_URL).toEqual({
      Ref: expect.stringMatching(/^TurnQueue/),
    });
    const workerPolicies = Object.values(
      template.findResources("AWS::IAM::Policy", {
        Properties: { Roles: [{ Ref: worker.Properties.Role["Fn::GetAtt"][0] }] },
      }),
    ) as {
      Properties: { PolicyDocument: { Statement: { Action: unknown; Resource: unknown }[] } };
    }[];
    expect(
      workerPolicies.flatMap((policy) => policy.Properties.PolicyDocument.Statement),
    ).toContainEqual(
      expect.objectContaining({
        Action: expect.arrayContaining(["sqs:SendMessage"]),
        Resource: { "Fn::GetAtt": [expect.stringMatching(/^TurnQueue/), "Arn"] },
      }),
    );
    // The longest turn plus a minute to post the reply and finish.
    expect(worker.Properties.Timeout).toBe(180);
    // Its own wake-ups go on for as long as a backlog does (NIC-2208).
    template.hasResourceProperties("AWS::Lambda::Function", {
      Timeout: 180,
      RecursiveLoop: "Allow",
    });
    // A message comes back only after the worker's timeout and a turn's 60-second lease.
    const queues = template.findResources("AWS::SQS::Queue", {
      Properties: { RedrivePolicy: Match.anyValue() },
    });
    const visibility = Object.values(queues).map(
      (q) => (q as { Properties: { VisibilityTimeout: number } }).Properties.VisibilityTimeout,
    );
    expect(visibility).toEqual([300]);
    // A short turn cap still leaves an approved write two minutes to run (NIC-1899).
    const short = Template.fromStack(
      build({ enabled: true, model: MODEL, caps: { maxSeconds: 30 } }).coworker!,
    );
    const shortWorker = Object.entries(short.findResources("AWS::Lambda::Function")).find(([id]) =>
      id.startsWith("TurnWorker"),
    )?.[1] as { Properties: { Timeout: number } } | undefined;
    expect(shortWorker?.Properties.Timeout).toBe(180);
    // The worker reads the chat secret and the grant key, and calls no Bedrock model on the API key.
    expect(JSON.stringify(template.findResources("AWS::IAM::Policy"))).toContain("ChatSecret");
    expect(
      JSON.stringify(
        workerPolicies.flatMap((policy) => policy.Properties.PolicyDocument.Statement),
      ),
    ).toContain("GrantKeySecret");
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false },
    });
    expect(JSON.stringify(template.toJSON())).not.toContain("bedrock-mantle");
  });

  it("gives every function more than Lambda's default 128 MB, but the small restore guard (NIC-2210)", () => {
    const functions = Template.fromStack(on.coworker!).findResources("AWS::Lambda::Function");
    const small = Object.entries(functions)
      .filter(([, fn]) => (fn as { Properties: { VpcConfig?: unknown } }).Properties.VpcConfig)
      .filter(
        ([, fn]) =>
          ((fn as { Properties: { MemorySize?: number } }).Properties.MemorySize ?? 128) < 256,
      );
    expect(small.map(([id]) => id)).toEqual([]);
  });

  it("puts Slack's endpoint behind a throttled HTTP API that queues and wakes the worker", () => {
    const template = Template.fromStack(on.coworker!);
    template.resourceCountIs("AWS::ApiGatewayV2::Api", 1);
    template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "$default",
      DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    });
    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    expect(
      Object.values(routes)
        .map((route) => (route as { Properties: { RouteKey: string } }).Properties.RouteKey)
        .sort(),
    ).toEqual([
      "GET /admin",
      "GET /admin/callback",
      "GET /admin/sign-in",
      "GET /connect",
      "GET /connect/callback",
      "GET /connect/slack",
      "GET /slack/manifest",
      "POST /admin/export",
      "POST /admin/pause",
      "POST /admin/resume",
      "POST /admin/sign-out",
      "POST /routines/{id}/webhook",
      "POST /slack/commands",
      "POST /slack/events",
      "POST /slack/interactions",
    ]);
    template.hasOutput("AdminPageUrl", Match.anyValue());
    template.hasOutput("AdminRedirectUrl", Match.anyValue());
    template.hasOutput("ConnectRedirectUrl", Match.anyValue());
    template.hasOutput("SlackEventsUrl", Match.anyValue());
    template.hasOutput("SlackAppManifestUrl", Match.anyValue());
    template.hasOutput("SlackInteractionsUrl", Match.anyValue());
    template.hasOutput("SlackCommandsUrl", Match.anyValue());
    template.hasOutput("TurnDeadLetterQueueUrl", {
      Value: { Ref: Match.stringLikeRegexp("^TurnDeadLetterQueue") },
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Timeout: 29,
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
      Environment: {
        Variables: Match.objectLike({
          COWORKER_CHAT_SECRET_ARN: Match.anyValue(),
          COWORKER_TURN_QUEUE_URL: { Ref: Match.stringLikeRegexp("^TurnQueue") },
          COWORKER_DATABASE_SECRET_ARN: Match.anyValue(),
          // `/coworker spend` reads the cap and the admins (NIC-1633).
          COWORKER_CONFIG: Match.anyValue(),
          // The connect pages seal a person's grant with the generated grant key (NIC-1871).
          COWORKER_GRANT_KEY_SECRET_ARN: { Ref: Match.stringLikeRegexp("^GrantKeySecret") },
        }),
      },
    });
    // The endpoint may send to the turn queue; only the worker reads it.
    const policies = JSON.stringify(template.findResources("AWS::IAM::Policy"));
    expect(policies).toContain("sqs:SendMessage");
    const endpoint = Object.values(
      template.findResources("AWS::Lambda::Function", { Properties: { Timeout: 29 } }),
    ) as { Properties: { Role: { "Fn::GetAtt": [string, string] } } }[];
    expect(endpoint).toHaveLength(1);
    const endpointPolicies = template.findResources("AWS::IAM::Policy", {
      Properties: { Roles: [{ Ref: endpoint[0]!.Properties.Role["Fn::GetAtt"][0] }] },
    });
    expect(JSON.stringify(endpointPolicies)).toContain("GrantKeySecret");
  });

  it("prunes the gateway's records once a day, with the configured retention", () => {
    const template = Template.fromStack(on.coworker!);
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "rate(1 day)",
      Target: Match.objectLike({ RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 2 }) }),
    });
    const prunes = template.findResources("AWS::Lambda::Function", {
      Properties: {
        Timeout: 300,
        // Unlike the export function, which may run as long, the prune posts nothing to Slack.
        Environment: {
          Variables: {
            COWORKER_CONFIG: Match.anyValue(),
            COWORKER_CHAT_SECRET_ARN: Match.absent(),
          },
        },
      },
    });
    expect(Object.keys(prunes)).toHaveLength(1);
    const variables = (
      Object.values(prunes)[0] as {
        Properties: { Environment: { Variables: Record<string, string> } };
      }
    ).Properties.Environment.Variables;
    expect(JSON.parse(variables.COWORKER_CONFIG!)).toMatchObject({ auditRetentionDays: 90 });
  });

  it("posts the weekly spend summary each Monday, with the config and the chat secret (NIC-1634)", () => {
    const template = Template.fromStack(on.coworker!);
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "cron(0 9 ? * MON *)",
      Target: Match.objectLike({ RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 2 }) }),
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Timeout: 60,
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
      Environment: {
        Variables: Match.objectLike({
          COWORKER_CONFIG: Match.anyValue(),
          COWORKER_CHAT_SECRET_ARN: Match.anyValue(),
          COWORKER_DATABASE_SECRET_ARN: Match.anyValue(),
        }),
      },
    });
  });

  it("starts due routines each minute, with the chat secret and the turn queue (NIC-1961)", () => {
    const template = Template.fromStack(on.coworker!);
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "rate(1 minute)",
      Target: Match.objectLike({ RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 0 }) }),
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
      Environment: {
        Variables: Match.objectLike({
          COWORKER_CHAT_SECRET_ARN: Match.anyValue(),
          COWORKER_DATABASE_SECRET_ARN: Match.anyValue(),
          COWORKER_TURN_QUEUE_URL: { Ref: Match.stringLikeRegexp("^TurnQueue") },
        }),
      },
    });
  });

  it("sends spend CSV requests from the chat endpoint to the export function (NIC-1635)", () => {
    const template = Template.fromStack(on.coworker!);
    template.hasResourceProperties("AWS::SQS::Queue", {
      MessageRetentionPeriod: 3600,
      VisibilityTimeout: 360,
    });
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: 1,
      EventSourceArn: { "Fn::GetAtt": [Match.stringLikeRegexp("^ExportQueue"), "Arn"] },
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          COWORKER_EXPORT_QUEUE_URL: { Ref: Match.stringLikeRegexp("^ExportQueue") },
        }),
      },
    });
  });

  it("lets the worker call Claude in Amazon Bedrock only when the config picks Bedrock", () => {
    const config = parseDeployConfig({
      ...EXAMPLE_CONFIG,
      coworker: { enabled: true, model: { ...MODEL, provider: "bedrock" } },
    });
    const template = Template.fromStack(buildApp(config, appWithoutBundling()).coworker!);
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: "bedrock-mantle:CreateInference", Resource: "*" }),
        ]),
      },
    });
  });

  it("lets destroy remove the database, with a snapshot, and purge remove it without one", () => {
    const config = parseDeployConfig({
      ...EXAMPLE_CONFIG,
      coworker: { enabled: true, model: MODEL },
    });
    const destroy = appWithoutBundling();
    destroy.node.setContext("lgtmoose:allowDatabaseDeletion", "true");
    const destroyed = Template.fromStack(buildApp(config, destroy).coworker!);
    destroyed.hasResourceProperties("AWS::RDS::DBInstance", { DeletionProtection: false });
    destroyed.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Snapshot" });

    const purge = appWithoutBundling();
    purge.node.setContext("lgtmoose:purge", "true");
    const purged = Template.fromStack(buildApp(config, purge).coworker!);
    purged.hasResourceProperties("AWS::RDS::DBInstance", { DeletionProtection: false });
    purged.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Delete" });
    purged.resourcePropertiesCountIs(
      "AWS::SecretsManager::Secret",
      { Tags: Match.arrayWith([{ Key: "lgtmoose:stack", Value: "Lgtmoose-Coworker" }]) },
      1,
    );
    purged.hasResource("AWS::SecretsManager::Secret", {
      DeletionPolicy: "Delete",
      Properties: Match.objectLike({
        Tags: Match.arrayWith([{ Key: "lgtmoose:stack", Value: "Lgtmoose-Coworker" }]),
      }),
    });
  }, 120_000);

  it("restores the database from a snapshot under a new id, keeping the old one's final snapshot (NIC-1665)", () => {
    const restore = (snapshot: string) =>
      Template.fromStack(
        build({ enabled: true, model: MODEL, restoreFromSnapshot: snapshot }).coworker!,
      );
    const template = restore("coworker-before-incident");
    const instances = template.findResources("AWS::RDS::DBInstance");
    const ids = Object.keys(instances);
    expect(ids).toHaveLength(1);
    const [id] = ids as [string];
    const construct = restoredDatabaseId("coworker-before-incident");
    // Pinned: a new id for the same text restores again on every install that restored.
    expect(construct).toBe("RestoredDatabasef0ede82a");
    expect(construct).toMatch(/^RestoredDatabase[0-9a-f]{8}$/);
    expect(id.startsWith(construct)).toBe(true);
    expect(instances[id]).toMatchObject({
      DeletionPolicy: "Snapshot",
      Properties: {
        DBSnapshotIdentifier: "coworker-before-incident",
        BackupRetentionPeriod: 7,
        DeletionProtection: true,
        MasterUserPassword: expect.anything(),
      },
    });
    // The snapshot holds the database's name and its encryption; a restore sets neither.
    expect(instances[id]!.Properties.DBName).toBeUndefined();
    expect(instances[id]!.Properties.StorageEncrypted).toBeUndefined();
    // It takes its storage size from the snapshot, which can be past 20 GiB (NIC-1740), and keeps
    // the configured maximum, 50 GiB by default.
    expect(instances[id]!.Properties.AllocatedStorage).toBeUndefined();
    expect(instances[id]!.Properties.MaxAllocatedStorage).toBe(50);
    // A snapshot near that maximum restores once it is raised (NIC-1797).
    const raised = Template.fromStack(
      build({
        enabled: true,
        model: MODEL,
        restoreFromSnapshot: "coworker-before-incident",
        databaseMaxStorageGiB: 120,
      }).coworker!,
    );
    raised.hasResourceProperties("AWS::RDS::DBInstance", {
      DBSnapshotIdentifier: "coworker-before-incident",
      AllocatedStorage: Match.absent(),
      MaxAllocatedStorage: 120,
    });
    raised.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "FreeStorageSpace",
      AlarmDescription: Match.stringLikeRegexp(
        "up to 120 GiB; past that, raise coworker.databaseMaxStorageGiB",
      ),
    });
    // A new password, in a new secret, which the functions and the migrations read.
    expect(JSON.stringify(instances[id]!.Properties.MasterUserPassword)).toContain(
      "RestoredDatabase",
    );
    const migrations = Object.values(
      template.findResources("AWS::CloudFormation::CustomResource"),
    ).find((resource) => resource.Properties.migrationsHash !== undefined) as {
      Properties: { databaseEndpoint: unknown; restoredFromSnapshot?: unknown };
    };
    expect(JSON.stringify(migrations.Properties.databaseEndpoint)).toContain(id);
    // The migrations step pauses the restored database before any function moves (NIC-1739).
    expect(migrations.Properties.restoredFromSnapshot).toBe("coworker-before-incident");
    // The new database's secret is kept with it, and the database's tag names it, as the runbook
    // finds it.
    const secrets = template.findResources("AWS::SecretsManager::Secret");
    const secretIds = Object.keys(secrets).filter((key) => key.includes("RestoredDatabase"));
    expect(secretIds).toHaveLength(1);
    const [secretId] = secretIds as [string];
    expect(secrets[secretId]).toMatchObject({
      DeletionPolicy: "Retain",
      Properties: {
        Tags: expect.arrayContaining([expect.objectContaining({ Key: "lgtmoose:stack" })]),
      },
    });
    expect(instances[id]!.Properties.Tags).toEqual(
      expect.arrayContaining([{ Key: "lgtmoose:credentials-secret", Value: { Ref: secretId } }]),
    );
    // Every function that reads the database reads the new one's secret.
    const readers = Object.values(template.findResources("AWS::Lambda::Function")).filter(
      (fn) => fn.Properties.Environment?.Variables?.COWORKER_DATABASE_SECRET_ARN !== undefined,
    );
    expect(readers.length).toBeGreaterThan(1);
    for (const fn of readers) {
      expect(JSON.stringify(fn.Properties.Environment.Variables)).not.toContain(
        "restoreFromSnapshot",
      );
      expect(fn.Properties.Environment.Variables.COWORKER_DATABASE_SECRET_ARN).toEqual({
        Ref: expect.stringMatching(new RegExp(`^${construct}SecretAttachment`)),
      });
    }
    // Every one but the migrations' own waits for the migrations step, which pauses the restored
    // database before any function moves to it (NIC-1739).
    const migrationsId = Object.keys(
      template.findResources("AWS::CloudFormation::CustomResource"),
    ).find((key) => key.startsWith("Migrations"))!;
    const waiting = Object.entries(template.findResources("AWS::Lambda::Function")).filter(
      ([key, fn]) =>
        !key.startsWith("MigrateFunction") &&
        fn.Properties.Environment?.Variables?.COWORKER_DATABASE_SECRET_ARN !== undefined,
    );
    expect(waiting.length).toBeGreaterThan(1);
    for (const [, fn] of waiting) expect(fn.DependsOn).toContain(migrationsId);
    // The restore guard names the snapshot, and the database waits for it, so a deploy that would
    // replace the restored database fails before the new one is built (NIC-1730).
    const guards = Object.entries(
      template.findResources("AWS::CloudFormation::CustomResource"),
    ).filter(([key]) => key.startsWith("RestoreGuard"));
    expect(guards).toHaveLength(1);
    const [[guardKey, guard]] = guards as [[string, { Properties: Record<string, unknown> }]];
    expect(guard.Properties.restoredFromSnapshot).toBe("coworker-before-incident");
    expect(guard.Properties.replaceRestoredDatabase).toBeUndefined();
    expect(guard.Properties.replaceRestoredId).toBeUndefined();
    // The stack tells the guard how it names a restored database, so the two can't drift apart.
    expect(guard.Properties.restoredPrefix).toBe("RestoredDatabase");
    expect(id.startsWith(guard.Properties.restoredPrefix as string)).toBe(true);
    expect(instances[id]!.DependsOn).toContain(guardKey);
    // So do the database's secret and subnet group: a refused deploy builds none of them.
    expect(secrets[secretId]!.DependsOn).toContain(guardKey);
    for (const group of Object.values(template.findResources("AWS::RDS::DBSubnetGroup"))) {
      expect(group.DependsOn).toContain(guardKey);
    }
    // It is told which database this deploy wants, and may only list the stack's resources.
    expect(guard.Properties.databaseId).toBe(id);
    const guardPolicies = Object.values(template.findResources("AWS::IAM::Policy")).filter((p) =>
      JSON.stringify(p).includes("cloudformation:"),
    );
    expect(guardPolicies).toHaveLength(1);
    expect(JSON.stringify(guardPolicies[0])).toContain(
      '"Action":"cloudformation:ListStackResources"',
    );
    expect(JSON.stringify(guardPolicies[0])).toContain(":stack/Lgtmoose-Coworker/*");
    const confirmed = Template.fromStack(
      build({
        enabled: true,
        model: MODEL,
        restoreFromSnapshot: "coworker-later",
        replaceRestoredDatabase: "coworker-before-incident",
      }).coworker!,
    );
    const confirmedGuard = Object.entries(
      confirmed.findResources("AWS::CloudFormation::CustomResource"),
    ).find(([key]) => key.startsWith("RestoreGuard"))![1];
    expect(confirmedGuard.Properties).toMatchObject({
      restoredFromSnapshot: "coworker-later",
      replaceRestoredDatabase: "coworker-before-incident",
      // The id the database restored from that snapshot has: the one this deploy may replace.
      replaceRestoredId: construct,
    });
    for (const fn of Object.values(confirmed.findResources("AWS::Lambda::Function"))) {
      expect(JSON.stringify(fn.Properties.Environment?.Variables ?? {})).not.toContain(
        "replaceRestoredDatabase",
      );
    }
    // With an alert channel, the migrations step may read the chat secret, to post that it paused
    // the restored database (NIC-1798); without one it can't.
    const migrateRole = (t: Template) => {
      const [fn] = Object.entries(t.findResources("AWS::Lambda::Function"))
        .filter(([key]) => key.startsWith("MigrateFunction"))
        .map(([, value]) => value);
      const roleId = (fn!.Properties.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
      const policies = Object.values(t.findResources("AWS::IAM::Policy")).filter((p) =>
        (p.Properties.Roles as unknown[]).some(
          (role) => JSON.stringify(role) === JSON.stringify({ Ref: roleId }),
        ),
      );
      expect(policies.length).toBeGreaterThan(0);
      return {
        variables: fn!.Properties.Environment.Variables as Record<string, unknown>,
        policies: JSON.stringify(policies),
      };
    };
    const chatSecretRef = (t: Template) =>
      Object.keys(t.findResources("AWS::SecretsManager::Secret")).find((k) =>
        k.startsWith("ChatSecret"),
      )!;
    const silent = migrateRole(template);
    expect(silent.variables.COWORKER_ALERT_CHANNEL).toBeUndefined();
    expect(silent.variables.COWORKER_CHAT_SECRET_ARN).toBeUndefined();
    expect(silent.policies).not.toContain(chatSecretRef(template));
    const alerting = Template.fromStack(
      build({
        enabled: true,
        model: MODEL,
        alertChannel: "C0ALERTS",
        restoreFromSnapshot: "coworker-before-incident",
      }).coworker!,
    );
    const announcing = migrateRole(alerting);
    expect(announcing.variables.COWORKER_ALERT_CHANNEL).toBe("C0ALERTS");
    expect(announcing.variables.COWORKER_CHAT_SECRET_ARN).toEqual({ Ref: chatSecretRef(alerting) });
    expect(announcing.policies).toContain(chatSecretRef(alerting));
    // Another snapshot restores again: a new id, so CloudFormation replaces the database.
    const [again] = Object.keys(restore("coworker-later").findResources("AWS::RDS::DBInstance"));
    expect(again?.startsWith(restoredDatabaseId("coworker-later"))).toBe(true);
    expect(restoredDatabaseId("coworker-later")).not.toBe(construct);
  }, 120_000);

  it("runs its own migrations at deploy, before the worker changes", () => {
    const template = Template.fromStack(on.coworker!);
    const migrations = Object.fromEntries(
      Object.entries(template.findResources("AWS::CloudFormation::CustomResource")).filter(
        ([key]) => key.startsWith("Migrations"),
      ),
    );
    expect(Object.keys(migrations)).toHaveLength(1);
    const [id, resource] = Object.entries(migrations)[0]!;
    expect(id).toMatch(/^Migrations/);
    expect(resource.Properties.migrationsHash).toMatch(/^[0-9a-f]{64}$/);
    // Without a restore it names no snapshot, so it pauses nothing (NIC-1739).
    expect(resource.Properties.restoredFromSnapshot).toBeUndefined();
    // Nor does it read the chat secret, which it needs only to post a restore's pause (NIC-1798).
    const migrateFunctions = Object.entries(template.findResources("AWS::Lambda::Function")).filter(
      ([key]) => key.startsWith("MigrateFunction"),
    );
    expect(migrateFunctions).toHaveLength(1);
    const migrateVariables = migrateFunctions[0]![1].Properties.Environment.Variables;
    expect(migrateVariables.COWORKER_CHAT_SECRET_ARN).toBeUndefined();
    expect(migrateVariables.COWORKER_ALERT_CHANNEL).toBeUndefined();
    // Nor does the restore guard, so the first restore goes through it (NIC-1730).
    const guard = Object.entries(
      template.findResources("AWS::CloudFormation::CustomResource"),
    ).find(([key]) => key.startsWith("RestoreGuard"));
    expect(guard?.[1].Properties.restoredFromSnapshot).toBeUndefined();
    const [database] = Object.values(template.findResources("AWS::RDS::DBInstance"));
    expect(database?.DependsOn).toContain(guard?.[0]);
    expect(guard?.[1].Properties.databaseId).toMatch(/^Database[0-9A-F]{8}$/);
    // Not the reviewer's migrations.
    const reviewer = Template.fromStack(on.data);
    const reviewerHash = Object.values(
      reviewer.findResources("AWS::CloudFormation::CustomResource"),
    )[0]?.Properties.migrationsHash;
    expect(resource.Properties.migrationsHash).not.toBe(reviewerHash);
    const workers = template.findResources("AWS::Lambda::Function", {
      Properties: {
        Environment: { Variables: Match.objectLike({ COWORKER_DATABASE_HOST: Match.anyValue() }) },
      },
    });
    const [worker] = Object.values(workers);
    expect(worker?.DependsOn).toEqual(expect.arrayContaining([id]));
  });

  it("logs every function, the providers' framework functions too, to a log group with the coworker's retention, deleted with the stack (NIC-1773)", () => {
    const template = Template.fromStack(on.coworker!);
    const logGroups = template.findResources("AWS::Logs::LogGroup");
    const functions = Object.entries(template.findResources("AWS::Lambda::Function"));
    expect(functions.some(([key]) => key.startsWith("MigrateProviderframeworkonEvent"))).toBe(true);
    expect(functions.some(([key]) => key.startsWith("RestoreGuardProviderframeworkonEvent"))).toBe(
      true,
    );
    // CDK's LogRetention function, which sets the database's log retention (NIC-1808).
    expect(
      functions.some(([key]) => key.startsWith("LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a")),
    ).toBe(true);
    for (const [key, fn] of functions) {
      const ref = fn.Properties.LoggingConfig?.LogGroup?.Ref as string | undefined;
      expect(ref, key).toBeDefined();
      const group = logGroups[ref!];
      // The coworker's retention on the example config's lean profile: a week.
      expect(group?.Properties.RetentionInDays, key).toBe(7);
      expect(group?.DeletionPolicy, key).toBe("Delete");
      expect(group?.UpdateReplacePolicy, key).toBe("Delete");
    }
  });

  it("keeps the providers' framework logs a month and the database's a week on the standard profile (NIC-1773, NIC-1809)", () => {
    const config = parseDeployConfig({
      ...EXAMPLE_CONFIG,
      profile: "standard",
      alarms: { email: "alarms@example.com" },
      coworker: { enabled: true, model: MODEL },
    });
    const template = Template.fromStack(buildApp(config, appWithoutBundling()).coworker!);
    const groups = template.findResources("AWS::Logs::LogGroup");
    for (const name of ["MigrateProviderLogs", "RestoreGuardProviderLogs", "LogRetentionLogs"]) {
      const group = Object.entries(groups).find(([key]) => key.startsWith(name));
      expect(group?.[1].Properties.RetentionInDays, name).toBe(30);
    }
    // The database's log export keeps a week without logRetentionDays, here on standard (NIC-1809).
    const databaseLogs = Object.values(template.findResources("Custom::LogRetention"));
    expect(databaseLogs).toHaveLength(1);
    expect(databaseLogs[0]?.Properties.RetentionInDays).toBe(7);
  }, 120_000);

  it("keeps every log group it defines, and the database's logs, for logRetentionDays when it is set (NIC-1809)", () => {
    const config = parseDeployConfig({
      ...EXAMPLE_CONFIG,
      logRetentionDays: 90,
      alarms: { email: "alarms@example.com" },
      coworker: { enabled: true, model: MODEL },
    });
    const template = Template.fromStack(buildApp(config, appWithoutBundling()).coworker!);
    const groups = Object.entries(template.findResources("AWS::Logs::LogGroup"));
    expect(groups.length).toBeGreaterThan(0);
    for (const [key, group] of groups) expect(group.Properties.RetentionInDays, key).toBe(90);
    const databaseLogs = Object.values(template.findResources("Custom::LogRetention"));
    expect(databaseLogs).toHaveLength(1);
    expect(databaseLogs[0]?.Properties.RetentionInDays).toBe(90);
  }, 120_000);

  it("alarms on errors, 5xx answers and a backlog of wake-ups (NIC-1663)", () => {
    const template = Template.fromStack(on.coworker!);
    const alarms = Object.values(template.findResources("AWS::CloudWatch::Alarm")).map(
      (alarm) => alarm.Properties as Record<string, unknown>,
    );
    const errors = alarms.filter((alarm) => alarm.MetricName === "Errors");
    expect(errors).toHaveLength(6);
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "5xx",
      Namespace: "AWS/ApiGateway",
      Threshold: 0,
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateNumberOfMessagesVisible",
      Statistic: "Minimum",
      EvaluationPeriods: 3,
    });
    // dead-letter, storage, 6 errors, 5xx, backlog, reply time, turn length, queue wait,
    // failed turns, spend
    expect(alarms).toHaveLength(15);
  });

  it("alarms on the worker's own reply time and turn length metrics (NIC-1669)", () => {
    const template = Template.fromStack(on.coworker!);
    const workerId = Object.keys(template.findResources("AWS::Lambda::Function")).find((id) =>
      id.startsWith("TurnWorker"),
    );
    expect(workerId).toBeDefined();
    const own = { Namespace: "LGTMoose/Coworker", ExtendedStatistic: "p90", EvaluationPeriods: 3 };
    const dimensions = [{ Name: "Function", Value: { Ref: workerId } }];
    // caps.maxSeconds defaults to 120.
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      ...own,
      MetricName: "ReplySeconds",
      Dimensions: dimensions,
      Threshold: 180,
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      ...own,
      MetricName: "TurnSeconds",
      Dimensions: dimensions,
      Threshold: 96,
    });
  });

  it("alarms on turns waiting in Postgres and on spend near the monthly cap (NIC-1669)", () => {
    const template = Template.fromStack(on.coworker!);
    const workerId = Object.keys(template.findResources("AWS::Lambda::Function")).find((id) =>
      id.startsWith("TurnWorker"),
    );
    const own = {
      Namespace: "LGTMoose/Coworker",
      Statistic: "Maximum",
      Dimensions: [{ Name: "Function", Value: { Ref: workerId } }],
    };
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      ...own,
      MetricName: "OldestQueuedSeconds",
      Threshold: 180,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 3,
      TreatMissingData: "notBreaching",
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      ...own,
      MetricName: "SpendAlertPercent",
      Threshold: 90,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 1,
      TreatMissingData: "notBreaching",
    });
  });

  it("alarms on several failed turns in an hour (NIC-2513)", () => {
    const template = Template.fromStack(on.coworker!);
    const workerId = Object.keys(template.findResources("AWS::Lambda::Function")).find((id) =>
      id.startsWith("TurnWorker"),
    );
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "LGTMoose/Coworker",
      MetricName: "FailedTurns",
      Statistic: "Sum",
      Dimensions: [{ Name: "Function", Value: { Ref: workerId } }],
      Period: 3600,
      Threshold: 2,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 1,
      TreatMissingData: "notBreaching",
    });
  });

  it("with alarms.email, every alarm notifies the coworker's own topic, subscribed to it", () => {
    const template = Template.fromStack(on.coworker!);
    template.resourceCountIs("AWS::SNS::Topic", 1);
    template.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: "alarms@example.com",
    });
    for (const [id, alarm] of Object.entries(template.findResources("AWS::CloudWatch::Alarm"))) {
      expect(alarm.Properties?.AlarmActions, id).toEqual([
        { Ref: expect.stringMatching(/^AlarmTopic/) },
      ]);
    }
  });

  it("with alarms.topicArn, every alarm notifies that topic, and without alarms none does", () => {
    const arn = "arn:aws:sns:us-east-1:123456789012:team-pager";
    const withArn = Template.fromStack(
      build({ enabled: true, model: MODEL }, { topicArn: arn }).coworker!,
    );
    withArn.resourceCountIs("AWS::SNS::Topic", 0);
    const armed = Object.entries(withArn.findResources("AWS::CloudWatch::Alarm"));
    expect(armed.length).toBeGreaterThan(0);
    for (const [id, alarm] of armed) expect(alarm.Properties?.AlarmActions, id).toEqual([arn]);

    const without = Template.fromStack(build({ enabled: true, model: MODEL }, {}).coworker!);
    without.resourceCountIs("AWS::SNS::Topic", 0);
    for (const [id, alarm] of Object.entries(without.findResources("AWS::CloudWatch::Alarm"))) {
      expect(alarm.Properties?.AlarmActions, id).toBeUndefined();
    }
  }, 120_000);
});
